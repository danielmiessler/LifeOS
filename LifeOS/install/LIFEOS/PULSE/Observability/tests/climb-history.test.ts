// Climb history: a compaction moves work-events.jsonl into work-events-archive/, and the climb keeps every point.
// Run from LIFEOS/PULSE/Observability: bun test tests/climb-history.test.ts
import { afterAll, afterEach, beforeEach, expect, jest, mock, spyOn, test } from "bun:test"
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { appendWorkEvents, foldToSnapshot } from "../../../../hooks/lib/work-events"

const root = mkdtempSync(join(tmpdir(), "climb-history-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

// Every test has its own STATE folder and loads its own Pulse, so none depends on another.
const configDir = process.env.CLAUDE_CONFIG_DIR
let LOG = "", SNAPSHOT = "", ARCHIVE = ""
beforeEach(() => {
  process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(root, "install-"))
  const state = join(process.env.CLAUDE_CONFIG_DIR, "LIFEOS", "MEMORY", "STATE")
  mkdirSync(state, { recursive: true })
  LOG = join(state, "work-events.jsonl")
  SNAPSHOT = join(state, "work.json")
  ARCHIVE = join(state, "work-events-archive")
})
afterEach(() => {
  jest.useRealTimers()
  mock.restore()
  if (configDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = configDir
})
let loads = 0
async function startPulse() {
  const pulse = await import(`../observability?${++loads}`) as typeof import("../observability")
  pulse.startObservability({ enabled: true })
  return { ...pulse, climb: () => (pulse.getClimbData().get("run") ?? []).map((p) => p.done) }
}

const T0 = Date.parse("2026-01-05T09:00:00Z")
const event = (n: number) => ({
  v: 1 as const, ts: new Date(T0 + n * 60_000).toISOString(), slug: "run", op: "upsert" as const, src: "test",
  fields: { task: "run", phase: "building", updatedAt: new Date().toISOString(), progress: `${n}/9` },
})
/** The nth criterion closes at minute n. */
const close = (...ns: number[]) => ns.forEach((n) => appendWorkEvents([event(n)], LOG))
const compact = () => {
  Bun.sleepSync(2) // an archive is named by its millisecond, and two compactions here can share one
  expect(foldToSnapshot(SNAPSHOT, LOG, 0)).toBe(true)
}
const closeAndCompact = (...ns: number[]) => ns.forEach((n) => { close(n); compact() })
const archives = () => readdirSync(ARCHIVE).filter((n) => n.endsWith(".jsonl")).sort().map((n) => join(ARCHIVE, n))
/** Puts a folder in an archive's place, which no read gets through, and returns the archive's text. */
const breakArchive = (path: string) => {
  const text = readFileSync(path, "utf-8")
  rmSync(path)
  mkdirSync(path)
  return text
}
/** From here on timers run only when a test says so, and every look at the clock takes 60 ms: two archives fill a step. */
const slowClock = () => {
  jest.useFakeTimers()
  let now = Date.now()
  spyOn(Date, "now").mockImplementation(() => (now += 60))
}

test("Pulse started after a compaction still has the points from before it", async () => {
  close(1, 2)
  compact()
  const { climb } = await startPulse()
  expect(climb()).toEqual([1, 2])
})

test("a compaction while Pulse runs keeps the older points, and new ones follow them", async () => {
  close(1)
  const { climb } = await startPulse()
  expect(climb()).toEqual([1])
  close(2) // written after the last read, archived before the next one
  compact()
  close(3)
  expect(climb()).toEqual([1, 2, 3])
})

test("a fresh log that has already outgrown the last read is not mistaken for the old one", async () => {
  close(1)
  const { climb } = await startPulse()
  expect(climb()).toEqual([1])
  compact()
  close(2, 3, 4, 5)
  expect(climb()).toEqual([1, 2, 3, 4, 5])
})

test("a fresh log of exactly the size of the last read is not mistaken for the old one", async () => {
  close(1)
  const size = statSync(LOG).size
  const { climb } = await startPulse()
  expect(climb()).toEqual([1])
  compact()
  close(2)
  expect(statSync(LOG).size).toBe(size)
  expect(climb()).toEqual([1, 2])
})

test("events that a compaction leaves in both files count once", async () => {
  closeAndCompact(1)
  const late = [event(2), event(3)].map((e) => JSON.stringify(e) + "\n").join("")
  appendFileSync(archives().at(-1)!, late)
  writeFileSync(LOG, late)
  const { climb } = await startPulse()
  expect(climb()).toEqual([1, 2, 3])
  compact() // the fresh log is archived in its turn, still starting with those events
  expect(climb()).toEqual([1, 2, 3])
})

test("a long archive is folded in steps of 100 ms, one at a time, and no poll is needed to finish it", async () => {
  closeAndCompact(1, 2, 3, 4, 5, 6)
  close(7)
  const { climb } = await startPulse()
  slowClock()
  expect(climb()).toEqual([1, 2, 7])
  expect([climb(), climb(), climb()]).toEqual([[1, 2, 7], [1, 2, 7], [1, 2, 7]]) // polls fold nothing and start no second run
  expect(jest.getTimerCount()).toBe(1)
  jest.runOnlyPendingTimers()
  expect(climb()).toEqual([1, 2, 3, 4, 7])
  jest.runOnlyPendingTimers()
  expect(climb()).toEqual([1, 2, 3, 4, 5, 6, 7])
  expect(jest.getTimerCount()).toBe(0)
})

test("a long archive keeps to the 500 newest climbs between its steps too", async () => {
  appendWorkEvents(Array.from({ length: 510 }, (_, i) => ({ ...event(1), slug: `old-${i}`, ts: new Date(T0 + i).toISOString() })), LOG)
  compact()
  closeAndCompact(2, 3)
  const { climb, getClimbData } = await startPulse()
  slowClock()
  expect(climb()).toEqual([2])
  expect(jest.getTimerCount()).toBe(1) // the fold is not done yet
  expect(getClimbData().size).toBe(500)
  expect(getClimbData().has("old-10")).toBe(false)
  expect(getClimbData().has("old-11")).toBe(true)
  jest.runOnlyPendingTimers()
  expect(climb()).toEqual([2, 3])
  expect(getClimbData().size).toBe(500)
})

test("a compaction while a long archive is being folded starts no second run", async () => {
  closeAndCompact(1, 2, 3, 4, 5, 6)
  close(7)
  const { climb } = await startPulse()
  slowClock()
  expect(climb()).toEqual([1, 2, 7])
  compact()
  close(8)
  expect(climb()).toEqual([1, 2, 3, 4, 8])
  expect(jest.getTimerCount()).toBe(1)
  for (let i = 0; i < 10; i++) jest.runOnlyPendingTimers()
  expect(climb()).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  expect(jest.getTimerCount()).toBe(0)
})

test("an archive that fails to read is tried again, and the points stay in order", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => {})
  closeAndCompact(1, 2, 3)
  close(4)
  const second = archives()[1]
  const text = breakArchive(second)
  const { climb } = await startPulse()
  jest.useFakeTimers()
  expect(climb()).toEqual([1, 4])
  expect(logged).toHaveBeenCalledTimes(1)
  close(5)
  expect(climb()).toEqual([1, 4, 5]) // the live log is still followed during the wait
  rmSync(second, { recursive: true })
  writeFileSync(second, text)
  jest.advanceTimersByTime(1000)
  expect(climb()).toEqual([1, 2, 3, 4, 5])
})

test("an archive that never reads costs its own points only, after three tries", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => {})
  closeAndCompact(1, 2, 3)
  close(4)
  breakArchive(archives()[1])
  const { climb } = await startPulse()
  jest.useFakeTimers()
  climb()
  for (let i = 0; i < 10; i++) jest.runOnlyPendingTimers()
  expect(climb()).toEqual([1, 3, 4])
  expect(logged).toHaveBeenCalledTimes(3)
  expect(jest.getTimerCount()).toBe(0)
})

test("a malformed criterion costs its own line only, not the rest of its archive", async () => {
  closeAndCompact(1)
  const malformed = { ...event(2), fields: { criteria: [null] } }
  appendFileSync(archives()[0], [malformed, event(3)].map((e) => JSON.stringify(e) + "\n").join(""))
  close(4)
  const { climb } = await startPulse()
  expect(climb()).toEqual([1, 3, 4])
})

test("an archive folder that cannot be read is logged, and the live points still show", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => {})
  writeFileSync(ARCHIVE, "a file where the folder should be")
  close(1)
  const { climb } = await startPulse()
  jest.useFakeTimers()
  expect(climb()).toEqual([1])
  expect(logged).toHaveBeenCalledTimes(1)
  for (let i = 0; i < 10; i++) jest.runOnlyPendingTimers()
  close(2)
  expect(climb()).toEqual([1, 2])
  expect(logged).toHaveBeenCalledTimes(3)
  expect(jest.getTimerCount()).toBe(0)
})

test("/api/algorithm serves the whole climb", async () => {
  close(1, 2)
  compact()
  close(3)
  const { handleObservabilityRequest } = await startPulse()
  const response = await handleObservabilityRequest(new Request("http://localhost:31337/api/algorithm"), undefined, "127.0.0.1")
  const { algorithms: [run] } = await response!.json() as { algorithms: { climb: { done: number }[]; iscDeltas: { closedTotal: number } }[] }
  expect(run.climb.map((p) => p.done)).toEqual([1, 2, 3])
  expect(run.iscDeltas.closedTotal).toBe(3)
})

test("an open dashboard gets the whole climb as soon as the last archive is in", async () => {
  closeAndCompact(1, 2, 3)
  const { handleObservabilityRequest } = await startPulse()
  slowClock()
  const gone = new AbortController()
  const response = await handleObservabilityRequest(new Request("http://localhost:31337/api/algorithm/stream", { signal: gone.signal }), undefined, "127.0.0.1")
  const frames = response!.body!.getReader()
  const nextClimb = async () => {
    const frame = new TextDecoder().decode((await frames.read()).value)
    return JSON.parse(frame.slice(frame.indexOf("data: ") + 6)).algorithms[0].climb.map((p: { done: number }) => p.done)
  }
  expect(await nextClimb()).toEqual([1, 2])
  jest.runOnlyPendingTimers()
  gone.abort() // closes the stream, so a frame that was never sent fails here instead of being waited for
  expect(await nextClimb()).toEqual([1, 2, 3])
})
