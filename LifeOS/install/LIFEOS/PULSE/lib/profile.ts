/**
 * Pulse profiler (Pulse ISA ISC-717): which JavaScript keeps the main thread busy, by function and file, from JSC's own
 * sampling profiler. Bun cannot name JS frames to the OS sampler, so this is how a freeze gets a name.
 *
 * Two uses: the first three minutes after boot are profiled once and summarised to the log and logs/pulse-profile.json,
 * and GET /api/debug/profile?seconds=N (loopback only) profiles N seconds on demand.
 */
import * as jsc from "bun:jsc"
// samplingProfilerStackTraces ships in Bun's runtime but not in its type definitions.
const { startSamplingProfiler } = jsc
const samplingProfilerStackTraces = (jsc as unknown as { samplingProfilerStackTraces: () => unknown }).samplingProfilerStackTraces
import { writeFileSync } from "node:fs"

type Frame = { name?: string; sourceURL?: string; line?: number }
type Trace = { timestamp: number; frames: Frame[] }
type Raw = { interval: number; traces: Trace[] }

let started = false
function ensure(): void { if (!started) { startSamplingProfiler(); started = true } }
const drain = (): Raw => samplingProfilerStackTraces() as unknown as Raw

const HOME_RE = /\/(?:Users|home)\/[^/]+\//
const where = (f: Frame) => `${f.name || "(anonymous)"} ${(f.sourceURL ?? "?").replace(HOME_RE, "~/").replace(/^.*\/LIFEOS\//, "LIFEOS/")}${f.line && f.line < 1e9 ? ":" + f.line : ""}`
const ours = (f: Frame) => !!f.sourceURL && /\/LIFEOS\/|\/hooks\//.test(f.sourceURL)

export interface ProfileSummary { seconds: number; samples: number; busyMs: number; selfTop: [string, number][]; ourTop: [string, number][] }

/** Samples counted by the frame running (self) and by the first frame in our own code (who to blame), in ms. */
export function summarize(raw: Raw, seconds: number, top = 20): ProfileSummary {
  const ms = raw.interval * 1000
  const self = new Map<string, number>(), mine = new Map<string, number>()
  for (const t of raw.traces) {
    const f0 = t.frames[0]
    if (f0) self.set(where(f0), (self.get(where(f0)) ?? 0) + ms)
    const fo = t.frames.find(ours)
    if (fo) mine.set(where(fo), (mine.get(where(fo)) ?? 0) + ms)
  }
  const sort = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, top).map(([k, v]) => [k, Math.round(v)] as [string, number])
  return { seconds, samples: raw.traces.length, busyMs: Math.round(raw.traces.length * ms), selfTop: sort(self), ourTop: sort(mine) }
}

export async function profileFor(seconds: number): Promise<ProfileSummary> {
  ensure()
  drain()
  await new Promise((r) => setTimeout(r, Math.min(120, Math.max(1, seconds)) * 1000))
  return summarize(drain(), seconds)
}

/** How often samples are thrown away once the boot report is written. JSC keeps every sample until it is drained. */
export const DRAIN_MS = 30_000

/**
 * Drains the sampler on a timer and throws the samples away, so a profiler that cannot be stopped holds none (ISC-1101).
 * Returns the stop function.
 */
export function keepDrained(drainFn: () => unknown = drain, everyMs = DRAIN_MS): () => void {
  const t = setInterval(() => { drainFn() }, everyMs)
  ;(t as unknown as { unref?: () => void }).unref?.()
  return () => clearInterval(t)
}

/** Profiles the boot window once and reports it: the log gets the top lines, the file gets the whole summary. */
export function profileBoot(log: (level: "info", msg: string, data: Record<string, unknown>) => void, file: string, seconds = 180): void {
  ensure()
  const t = setTimeout(() => {
    const s = summarize(drain(), seconds)
    try { writeFileSync(file, JSON.stringify(s, null, 2)) } catch { /* the log line below still carries the top */ }
    log("info", "boot profile", { busyMs: s.busyMs, seconds, ourTop: s.ourTop.slice(0, 8) })
    keepDrained()
  }, seconds * 1000) as { unref?: () => void } | number
  if (typeof t === "object") t.unref?.()
}
