/**
 * Block watch (Pulse ISA ISC-717): no main-thread stall goes unattributed.
 *
 * Every timer callback is timed, and one that runs longer than `timerMs` logs its registration site (the line that
 * called setTimeout or setInterval). A lag monitor ticks every `tickMs` on the original setInterval and logs any
 * stall over `lagMs`, naming the timer that last blocked and the request that started just before, when either fits
 * the window. Installed once, before modules load, so every module's timers are covered without any module opting in.
 */
type Log = (level: "warn", msg: string, data: Record<string, unknown>) => void
type Timerish = (fn: unknown, ms?: number, ...rest: unknown[]) => unknown

const HOME_RE = /\/(?:Users|home)\/[^/]+\//g

/** The first stack frame outside this file, with the home folder taken off. */
export function siteFrom(stack: string): string {
  const frames = stack.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("at ") && !/block-watch\.ts:/.test(l))
  // Engine frames ("native", "<anonymous>") say nothing about who set the timer; the first frame in a real file does.
  const frame = frames.find((l) => /\/[^\s)]+\.(ts|js|tsx):\d+/.test(l) && !l.includes("native")) ?? frames[0]
  return (frame ?? "at unknown").slice(3).replace(HOME_RE, "~/").slice(0, 180)
}

export interface BlockWatch { noteRequest(path: string): void; stop(): void }

export function installBlockWatch(log: Log, o: { timerMs?: number; lagMs?: number; tickMs?: number; target?: Record<string, unknown> } = {}): BlockWatch {
  const timerMs = o.timerMs ?? 200, lagMs = o.lagMs ?? 300, tickMs = o.tickMs ?? 100
  const g = (o.target ?? globalThis) as Record<string, unknown>
  const origTimeout = g.setTimeout as Timerish, origInterval = g.setInterval as Timerish
  let lastTimer = { at: 0, site: "" }, lastRequest = { at: 0, path: "" }
  const wrap = (orig: Timerish): Timerish => function (fn: unknown, ms?: number, ...rest: unknown[]) {
    if (typeof fn !== "function") return orig(fn, ms, ...rest)
    const site = siteFrom(new Error().stack ?? "")
    return orig(function (this: unknown, ...args: unknown[]) {
      const t = performance.now()
      try { return (fn as (...a: unknown[]) => unknown).apply(this, args) }
      finally {
        const d = performance.now() - t
        if (d > timerMs) { lastTimer = { at: Date.now(), site }; log("warn", "event loop blocked", { ms: Math.round(d), by: "timer", site }) }
      }
    }, ms, ...rest)
  }
  g.setTimeout = wrap(origTimeout)
  g.setInterval = wrap(origInterval)
  let expected = performance.now() + tickMs
  const lag = origInterval(() => {
    const now = performance.now(), late = now - expected
    expected = now + tickMs
    if (late <= lagMs) return
    const within = (at: number) => Date.now() - at < late + 1000
    log("warn", "event loop stalled", {
      ms: Math.round(late),
      timer: within(lastTimer.at) ? lastTimer.site : null,
      request: within(lastRequest.at) ? lastRequest.path : null,
    })
  }, tickMs) as { unref?: () => void } | number
  if (typeof lag === "object") lag.unref?.()
  return {
    noteRequest(path: string) { lastRequest = { at: Date.now(), path: path.slice(0, 120) } },
    stop() { g.setTimeout = origTimeout; g.setInterval = origInterval; clearInterval(lag as never) },
  }
}
