#!/usr/bin/env bun
/**
 * @version 2.0.1.0
 * Cost Aggregator — scans Claude Code session JSONLs for token usage data
 * and computes per-session costs.
 *
 * Data source: ~/.claude/projects/{project}/{uuid}.jsonl, plus every agent transcript under
 *   {uuid}/subagents/ at any depth (subagents/agent-*.jsonl and subagents/workflows/<wf>/agent-*.jsonl)
 * Output: MEMORY/OBSERVABILITY/session-costs.jsonl
 *
 * Incremental by file size: a row is recomputed when its transcript's size differs from the
 * fileSize recorded on the row, so a session that keeps growing keeps being re-priced instead
 * of freezing at its first sighting. The file is loaded as a Map keyed by sessionId and written
 * back atomically (tmp + rename), so a re-run or --full never appends a duplicate. Unchanged
 * rows keep their place; recomputed rows move to the end, where the tail-window readers look.
 * Rows whose transcript was pruned are kept. Usage is counted once per API request
 * (requestId ?? message.id, the line with the largest output_tokens), because one response is
 * written as one transcript line per content block.
 * A transcript with no priced assistant usage has no row; its size is remembered in
 * aggregator-state.json `empty` and it is re-read only once that size changes, so each run's
 * reads are bounded to changed transcripts (plus the backfill budget). Such files count as
 * `empty`, never `errors`; `errors` is only a transcript that could not be read.
 * Called by Pulse cron every 15 minutes or directly for initial scan.
 *
 * 2.1.0 (public issue #2284, @jacobo-ortiz): no frozen rows, one count per request, workflow
 * agent transcripts counted. Rows older than ROW_VERSION are recomputed once.
 */

import { join, basename, dirname } from "path"
import { existsSync, readFileSync, writeFileSync, renameSync, readdirSync, statSync, mkdirSync } from "fs"
import { homedir } from "node:os";
import { pricingFor, currentModel, type Pricing } from "../../TOOLS/models"
import { invariant } from "../../TOOLS/Invariant"
import { claudeDirFor } from "../../TOOLS/Paths"

const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir()
const LIFEOS_DIR = join(claudeDirFor(process.env, HOME), "LIFEOS")
const PROJECTS_DIR = join(claudeDirFor(process.env, HOME), "projects")
const OUTPUT_FILE = join(LIFEOS_DIR, "MEMORY", "OBSERVABILITY", "session-costs.jsonl")
const STATE_FILE = join(LIFEOS_DIR, "PULSE", "Performance", "aggregator-state.json")

// Prices come from LIFEOS/TOOLS/model-pricing.json, generated daily by ModelSync
// from Anthropic's public pricing page — no table lives here. pricingFor() resolves
// exact id → same family+version (dated ids) → the tier's current row. Cache
// writes are priced by TTL: transcripts carry usage.cache_creation with separate
// ephemeral_5m / ephemeral_1h counts, and the 1h rate is 1.6× the 5m rate.
const unpriced = new Set<string>()
function getPricing(model: string): Pricing {
  const hit = pricingFor(model)
  if (hit) return hit.pricing
  if (!unpriced.has(model)) {
    unpriced.add(model)
    console.error(`[cost-aggregator] no price row for '${model}' — falling back to CURRENT.sonnet; run ModelSync --sync`)
  }
  return pricingFor(currentModel("sonnet"))?.pricing ?? { input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 }
}

interface SessionCost {
  sessionId: string
  project: string
  firstTimestamp: string
  lastTimestamp: string
  models: Record<string, number> // model -> message count
  primaryModel: string
  messageCount: number
  inputTokens: number
  outputTokens: number
  cacheWriteTokens: number
  cacheReadTokens: number
  totalTokens: number
  costInput: number
  costOutput: number
  costCacheWrite: number
  costCacheRead: number
  costTotal: number
  fileSize: number
  filePath: string
  /** Bumped when the counting rules change; a row below ROW_VERSION is recomputed once (public issue #2284, @jacobo-ortiz). */
  rowVersion?: number
}

const ROW_VERSION = 2
/** Re-pricing rows written under older counting rules reads their whole transcripts (the install's projects/ is tens of GB),
 *  so it is spread over runs: at most this many transcript bytes per run. A transcript that changed size is never deferred. */
const BACKFILL_BYTES_PER_RUN = 512 * 1024 * 1024

/** A transcript that was read and holds no priced assistant usage, so it has no row. Remembered so it is not
 *  re-read every run while its size is unchanged (they are thousands of files on a long-lived install). */
interface EmptyEntry { fileSize: number; rowVersion: number }

interface AggregatorState {
  lastScanMs: number
  sessionsProcessed: number
  /** candidate id -> the size it had when it was read and found to have no usage. */
  empty: Record<string, EmptyEntry>
}

function loadState(): AggregatorState {
  const fresh: AggregatorState = { lastScanMs: 0, sessionsProcessed: 0, empty: {} }
  try {
    if (!existsSync(STATE_FILE)) return fresh
    const d = JSON.parse(readFileSync(STATE_FILE, "utf-8"))
    if (!d || typeof d !== "object") return fresh
    const empty: Record<string, EmptyEntry> = {}
    if (d.empty && typeof d.empty === "object") {
      for (const [id, e] of Object.entries(d.empty as Record<string, any>)) {
        if (typeof e?.fileSize === "number" && typeof e?.rowVersion === "number") empty[id] = { fileSize: e.fileSize, rowVersion: e.rowVersion }
      }
    }
    return {
      lastScanMs: typeof d.lastScanMs === "number" ? d.lastScanMs : 0,
      sessionsProcessed: typeof d.sessionsProcessed === "number" ? d.sessionsProcessed : 0,
      empty,
    }
  } catch { return fresh }
}

/** Atomic write of the state file: tmp file in the same dir, then rename. */
function saveState(state: AggregatorState) {
  for (const [id, e] of Object.entries(state.empty)) {
    invariant(Number.isFinite(e.fileSize) && e.fileSize >= 0, `aggregator-state empty entry ${id} has a bad fileSize: ${e.fileSize}`)
  }
  mkdirSync(dirname(STATE_FILE), { recursive: true })
  const tmp = `${STATE_FILE}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(state, null, 2))
  renameSync(tmp, STATE_FILE)
}

/** The ledger as sessionId -> {raw line, fileSize, rowVersion}, insertion-ordered. A later line for the same id wins. */
interface LedgerEntry { line: string; fileSize: number | undefined; rowVersion: number }
function loadLedger(): Map<string, LedgerEntry> {
  const ledger = new Map<string, LedgerEntry>()
  try {
    if (!existsSync(OUTPUT_FILE)) return ledger
    for (const line of readFileSync(OUTPUT_FILE, "utf-8").split("\n")) {
      if (!line.trim()) continue
      try {
        const d = JSON.parse(line)
        if (!d.sessionId) continue
        ledger.delete(d.sessionId) // a repeated id keeps the later row, at the later position
        ledger.set(d.sessionId, { line, fileSize: typeof d.fileSize === "number" ? d.fileSize : undefined, rowVersion: d.rowVersion ?? 1 })
      } catch { /* skip malformed */ }
    }
  } catch { /* no existing file */ }
  return ledger
}

/** Every agent transcript below a session's subagents/ dir, at any depth. journal.jsonl and other non-agent files are not transcripts. */
function agentFiles(dir: string): string[] {
  const out: string[] = []
  let names: string[]
  try { names = readdirSync(dir) } catch { return out }
  for (const name of names) {
    const full = join(dir, name)
    let st: ReturnType<typeof statSync>
    try { st = statSync(full) } catch { continue }
    if (st.isDirectory()) out.push(...agentFiles(full))
    else if (/^agent-.*\.jsonl$/.test(name)) out.push(full)
  }
  return out
}

/** Atomic write of the whole ledger: tmp file in the same dir, then rename. */
function writeLedger(ledger: Map<string, LedgerEntry>, uniqueBefore: number) {
  invariant(ledger.size >= uniqueBefore, `session-costs rewrite would drop rows: ${ledger.size} < ${uniqueBefore}`)
  const seen = new Set<string>()
  const lines: string[] = []
  for (const [id, e] of ledger) {
    invariant(!seen.has(id), `duplicate sessionId in session-costs rewrite: ${id}`)
    seen.add(id)
    lines.push(e.line)
  }
  const tmp = `${OUTPUT_FILE}.tmp-${process.pid}`
  writeFileSync(tmp, lines.length ? lines.join("\n") + "\n" : "")
  renameSync(tmp, OUTPUT_FILE)
}

/** A read transcript is a priced row, or empty (no priced assistant usage), or an error (unreadable; retried next run). */
type ReadResult = { kind: "row"; cost: SessionCost } | { kind: "empty"; fileSize: number } | { kind: "error" }

function processSessionFile(filePath: string, projectSlug: string): ReadResult {
  try {
    // fileSize is the byte count actually read, so a transcript that grows mid-read is re-read next run.
    const buf = readFileSync(filePath)
    const fileSize = buf.length
    const lines = buf.toString("utf-8").split("\n").filter(Boolean)

    // One API response is written as one line per content block with the same usage repeated.
    // Count each request once, at the line with the largest output_tokens (the final one), keyed
    // requestId ?? message.id. A line with neither id is its own request. Public issue #2284, @jacobo-ortiz.
    const requests = new Map<string, any>()
    const keyless: any[] = []
    const stamps: string[] = []
    for (const line of lines) {
      let d: any
      try { d = JSON.parse(line) } catch { continue }
      if (d.type !== "assistant") continue
      const msg = d.message
      if (!msg?.usage) continue
      if ((msg.model || "<unknown>") === "<synthetic>") continue
      if (d.timestamp && typeof d.timestamp === "string") stamps.push(d.timestamp)
      const rid: string | undefined = d.requestId ?? msg.id
      if (!rid) { keyless.push(d); continue }
      const prev = requests.get(rid)
      if (!prev || (msg.usage.output_tokens ?? 0) >= (prev.message.usage.output_tokens ?? 0)) requests.set(rid, d)
    }

    const models: Record<string, number> = {}
    let messageCount = 0
    let inputTokens = 0
    let outputTokens = 0
    let cacheWriteTokens = 0
    let cacheReadTokens = 0
    let firstTimestamp = ""
    let lastTimestamp = ""
    let costInput = 0
    let costOutput = 0
    let costCacheWrite = 0
    let costCacheRead = 0

    for (const d of [...requests.values(), ...keyless]) {
      const msg = d.message
      const model = msg.model || "<unknown>"
      const usage = msg.usage

      const pricing = getPricing(model)
      const inTok = usage.input_tokens ?? 0
      const outTok = usage.output_tokens ?? 0
      const cwTok = usage.cache_creation_input_tokens ?? 0
      const crTok = usage.cache_read_input_tokens ?? 0
      // TTL split: when the breakdown is present, price 1h writes at the 1h rate;
      // otherwise (older transcripts) treat all writes as 5m.
      const cw1h = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0
      const cw5m = usage.cache_creation ? (usage.cache_creation.ephemeral_5m_input_tokens ?? 0) : cwTok

      inputTokens += inTok
      outputTokens += outTok
      cacheWriteTokens += cwTok
      cacheReadTokens += crTok
      models[model] = (models[model] ?? 0) + 1
      messageCount++

      costInput += (inTok * pricing.input) / 1_000_000
      costOutput += (outTok * pricing.output) / 1_000_000
      costCacheWrite += (cw5m * pricing.cacheWrite5m + cw1h * pricing.cacheWrite1h) / 1_000_000
      costCacheRead += (crTok * pricing.cacheRead) / 1_000_000
    }
    for (const ts of stamps) {
      if (!firstTimestamp || ts < firstTimestamp) firstTimestamp = ts
      if (!lastTimestamp || ts > lastTimestamp) lastTimestamp = ts
    }

    if (messageCount === 0) return { kind: "empty", fileSize }

    const primaryModel = Object.entries(models).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "<unknown>"
    const sessionId = basename(filePath, ".jsonl")

    return { kind: "row", cost: {
      sessionId,
      project: projectSlug,
      firstTimestamp,
      lastTimestamp,
      models,
      primaryModel,
      messageCount,
      inputTokens,
      outputTokens,
      cacheWriteTokens,
      cacheReadTokens,
      totalTokens: inputTokens + outputTokens + cacheWriteTokens + cacheReadTokens,
      costInput: Math.round(costInput * 10000) / 10000,
      costOutput: Math.round(costOutput * 10000) / 10000,
      costCacheWrite: Math.round(costCacheWrite * 10000) / 10000,
      costCacheRead: Math.round(costCacheRead * 10000) / 10000,
      costTotal: Math.round((costInput + costOutput + costCacheWrite + costCacheRead) * 10000) / 10000,
      fileSize,
      filePath,
      rowVersion: ROW_VERSION,
    } }
  } catch {
    return { kind: "error" }
  }
}

async function main() {
  const startMs = Date.now()
  const state = loadState()
  const ledger = loadLedger()
  const uniqueBefore = ledger.size
  const isFullScan = process.argv.includes("--full")

  if (!existsSync(PROJECTS_DIR)) {
    console.log("No projects directory found")
    process.exit(0)
  }

  // Ensure output directory exists
  const outDir = dirname(OUTPUT_FILE)
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true })

  // Find all project directories
  const projectDirs: string[] = []
  try {
    for (const entry of readdirSync(PROJECTS_DIR)) {
      const full = join(PROJECTS_DIR, entry)
      try {
        if (statSync(full).isDirectory()) projectDirs.push(full)
      } catch { /* skip inaccessible */ }
    }
  } catch {
    console.log("Cannot read projects directory")
    process.exit(0)
  }

  // Candidates: session transcripts (direct children) and every agent transcript under <session>/subagents/ at any depth.
  const candidates: { filePath: string; projectSlug: string; id: string }[] = []
  for (const projDir of projectDirs) {
    const projectSlug = basename(projDir)
    let entries: string[]
    try { entries = readdirSync(projDir) } catch { continue }
    for (const entry of entries) {
      if (entry.endsWith(".jsonl")) {
        candidates.push({ filePath: join(projDir, entry), projectSlug, id: entry.replace(/\.jsonl$/, "") })
        continue
      }
      for (const filePath of agentFiles(join(projDir, entry, "subagents"))) {
        candidates.push({ filePath, projectSlug, id: basename(filePath, ".jsonl") })
      }
    }
  }

  let recomputed = 0
  let added = 0
  let skipped = 0
  let deferred = 0
  let empty = 0
  let errors = 0
  let backfillBytes = 0
  // Rebuilt each run from the candidates still on disk, so entries for pruned transcripts drop out.
  const emptyNext: Record<string, EmptyEntry> = {}

  for (const { filePath, projectSlug, id } of candidates) {
    let size: number
    try { size = statSync(filePath).size } catch { continue }
    const existing = ledger.get(id)
    const knownEmpty = state.empty[id]
    // Unchanged transcript, same counting rules: the row (or the known absence of one) is current.
    // Per-run reads are bounded to transcripts that changed size, plus the backfill budget below.
    if (!isFullScan && existing && existing.fileSize === size && existing.rowVersion >= ROW_VERSION) { skipped++; continue }
    if (!isFullScan && knownEmpty && knownEmpty.fileSize === size && knownEmpty.rowVersion >= ROW_VERSION) {
      emptyNext[id] = knownEmpty
      skipped++
      continue
    }
    // Unchanged transcript under older counting rules: re-read within this run's byte budget, the rest next run.
    const unchangedOlderRules = (existing && existing.fileSize === size) || (knownEmpty && knownEmpty.fileSize === size)
    if (!isFullScan && unchangedOlderRules) {
      if (backfillBytes > 0 && backfillBytes + size > BACKFILL_BYTES_PER_RUN) {
        if (knownEmpty) emptyNext[id] = knownEmpty
        deferred++
        continue
      }
      backfillBytes += size
    }

    const result = processSessionFile(filePath, projectSlug)
    // Unreadable now: no entry, so it is retried next run.
    if (result.kind === "error") { errors++; continue }
    // Read and holds no priced usage: remembered at the size it was read, re-read only once it changes.
    if (result.kind === "empty") { emptyNext[id] = { fileSize: result.fileSize, rowVersion: ROW_VERSION }; empty++; continue }
    const cost = result.cost
    // Replace in place of the old row, at the end, so tail readers see the recomputed row.
    ledger.delete(id)
    ledger.set(id, { line: JSON.stringify(cost), fileSize: cost.fileSize, rowVersion: ROW_VERSION })
    if (existing) recomputed++
    else added++
  }

  // Rewrite only when something changed.
  if (recomputed + added > 0) writeLedger(ledger, uniqueBefore)

  state.lastScanMs = Date.now()
  state.sessionsProcessed += added + recomputed
  state.empty = emptyNext
  saveState(state)

  const elapsed = Date.now() - startMs
  console.log(`Cost aggregation complete: ${added} new, ${recomputed} recomputed, ${skipped} skipped, ${deferred} deferred, ${empty} empty, ${errors} errors (${elapsed}ms)`)
}

main().catch((err) => {
  console.error("Cost aggregator failed:", err)
  process.exit(1)
})
