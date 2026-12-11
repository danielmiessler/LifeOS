/**
 * A builder that runs one costly, synchronous projection in a Bun Worker so it never stalls Pulse's main thread
 * (Pulse ISA F54, ISC-1110). The team views (Observability/teams-routes.ts) and the campaign overview
 * (modules/campaigns.ts) both build their saved copies (lib/saved-copy.ts) through it.
 *
 * A build posts { id, req } to the worker and waits for { id, text } or { id, error: { message, kind? } }. Each build
 * has its own id and its own timeout: a hung worker is terminated, every build waiting on it is failed, and the next
 * build starts a new one. When the worker cannot start, or dies before it ever answered, every build runs in-thread
 * through `inThread` instead and the reason is logged once; a worker that answered once and later dies is simply
 * started again. A request that a structured clone cannot carry is built in-thread too. An error the projection
 * raises on purpose crosses the thread as its message and a `kind`, and `reviveError` rebuilds the caller's own error
 * class from them.
 *
 * The worker file calls `workerHandler` for its `onmessage`, which is the other half of that protocol.
 *
 * shortcut: one worker per builder, so builds queue behind each other inside it, and a timeout abandons every build
 * waiting on that worker, not only the slow one; upgrade to a pool when two builders' work must overlap.
 */
import { invariant } from "../../TOOLS/Invariant";

/** What a worker posts back for one request. */
export type WorkerReply = { id: number; text: string } | { id: number; error: { message: string; kind?: string } };

export interface WorkerBuilderOptions<Req> {
  /** Prefix of the log line, e.g. "teams". */
  label: string;
  /** What the worker builds, for the log line and the timeout message, e.g. "team projection". */
  subject: string;
  workerUrl: string;
  /** A build that takes longer than this is abandoned and its worker replaced. */
  timeoutMs: number;
  /** The same projection the worker runs, used when the worker cannot be. */
  inThread: (req: Req) => string | Promise<string>;
  /** False for a request a structured clone cannot carry (a function inside it); such a build runs in-thread. Default: always. */
  cloneable?: (req: Req) => boolean;
  /** Rebuilds an expected error from the message and kind it crossed the thread with; null means a plain Error. */
  reviveError?: (message: string, kind: string) => Error | null;
}

export interface WorkerBuilder<Req> {
  build(req: Req): Promise<string>;
  /** True while a worker is up and being used. */
  inUse(): boolean;
  /** Stops the worker and fails every build waiting on it; the next build starts a new one unless it never could. */
  close(): void;
}

/** The worker died or could not run; the build falls back in-thread. Never leaves this module. */
class WorkerFailed extends Error {}

interface Waiting {
  resolve: (text: string) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export function workerBuilder<Req>(opts: WorkerBuilderOptions<Req>): WorkerBuilder<Req> {
  invariant(opts.label.length > 0 && opts.subject.length > 0, "a worker builder is named for its log line");
  invariant(Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0, "a worker builder has a positive timeout");
  invariant(opts.workerUrl.length > 0, "a worker builder has a worker to start");

  let worker: Worker | null = null;
  let everAnswered = false;
  let unusable = false;
  let logged = false;
  let seq = 0;
  const waiting = new Map<number, Waiting>();

  const logOnce = (why: string) => {
    if (logged) return;
    logged = true;
    console.error(`[${opts.label}] the ${opts.subject} worker cannot be used (${why}); building in-thread`);
  };
  const failAll = (error: Error) => {
    for (const w of waiting.values()) { clearTimeout(w.timer); w.reject(error); }
    waiting.clear();
  };

  function start(): Worker | null {
    if (unusable) return null;
    if (worker) return worker;
    try {
      // The worker gets the environment as it is now: Bun otherwise hands it the one the process started with, not later changes to process.env.
      const w = new Worker(opts.workerUrl, { env: { ...process.env } as Record<string, string> });
      w.onmessage = (e: MessageEvent) => {
        const m = e.data as WorkerReply;
        const slot = waiting.get(m.id);
        if (!slot) return;
        waiting.delete(m.id);
        clearTimeout(slot.timer);
        everAnswered = true;
        if ("error" in m) {
          const { message, kind } = m.error;
          slot.reject((kind !== undefined ? opts.reviveError?.(message, kind) : null) ?? new Error(message));
        } else slot.resolve(m.text);
      };
      w.onerror = (e) => {
        if (!everAnswered) unusable = true; // it never answered: stop trying
        if (worker === w) worker = null;
        failAll(new WorkerFailed((e as ErrorEvent).message ?? String(e)));
      };
      (w as unknown as { unref?: () => void }).unref?.(); // Bun's Worker has unref; the DOM type lacks it
      return (worker = w);
    } catch (e) {
      unusable = true;
      logOnce(e instanceof Error ? e.message : String(e));
      return null;
    }
  }

  return {
    async build(req) {
      const w = (opts.cloneable?.(req) ?? true) ? start() : null;
      if (!w) return opts.inThread(req);
      try {
        return await new Promise<string>((resolve, reject) => {
          const id = ++seq;
          const timer = setTimeout(() => {
            waiting.delete(id);
            if (worker === w) worker = null; // a hung projection is abandoned; the next build starts a fresh worker
            w.terminate();
            failAll(new Error(`${opts.subject} abandoned: its worker was replaced after a timeout`)); // the others waited on the dead worker too
            reject(new Error(`${opts.subject} timed out after ${opts.timeoutMs} ms`));
          }, opts.timeoutMs);
          waiting.set(id, { resolve, reject, timer });
          try {
            w.postMessage({ id, req });
          } catch (e) { // the request could not be cloned: this build fails, it does not leave a timer behind to kill the worker
            waiting.delete(id);
            clearTimeout(timer);
            reject(e);
          }
        });
      } catch (e) {
        if (!(e instanceof WorkerFailed)) throw e;
        logOnce(e.message);
        return opts.inThread(req);
      }
    },
    inUse: () => worker !== null,
    close() {
      failAll(new Error(`${opts.subject} worker closed`));
      worker?.terminate();
      worker = null;
    },
  };
}

/** The scope a worker file posts from. */
export interface WorkerScope { postMessage(m: unknown): void }

/**
 * The worker half: the `onmessage` of a worker file. `run` is the projection; an error it throws is posted as an
 * answer, with the kind `kindOf` names for it (an expected error) or none (a loud failure on the main side).
 */
export function workerHandler<Req>(
  scope: WorkerScope,
  run: (req: Req) => string,
  extra: { kindOf?: (err: unknown) => string | undefined; describe?: (err: unknown) => string } = {},
): (e: MessageEvent) => void {
  const describe = extra.describe ?? ((err: unknown) => (err instanceof Error ? err.message : String(err)));
  return (e: MessageEvent) => {
    const { id, req } = e.data as { id: number; req: Req };
    try {
      scope.postMessage({ id, text: run(req) } satisfies WorkerReply);
    } catch (err) {
      const kind = extra.kindOf?.(err);
      scope.postMessage({ id, error: kind === undefined ? { message: describe(err) } : { message: describe(err), kind } } satisfies WorkerReply);
    }
  };
}
