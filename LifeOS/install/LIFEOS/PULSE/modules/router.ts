/**
 * Router — Pulse module behind /router (Pulse ISA F55, ISC-1111 and ISC-1115; data rules in Router ISA F39).
 *
 *   GET /api/router?range=24h|7d|30d|90d|all|card   the page's ranges: the lanes' days and the share chart's hour, day or week buckets
 *   GET /api/router?days=14|30|90 the last 14, 30 or 90 days by day (default 30); any other value is a 400
 *   GET /api/router?window=card   from the day of the newest routing-card marker to today
 *
 * Until a window's first saved copy exists the route answers 202 with { state: "building" } at once and builds
 * behind it, so the page shows a building state instead of waiting on the first build. A build that fails answers a
 * plain sentence; the error itself goes to Pulse's log, never to the page.
 *
 * One answer carries the recorded route days (LIFEOS/ROUTER/RouteLedger.ts over the Replay stream route-turn), the
 * computed routing markers and the per-day doctrine churn (from git, through the same module), the principal's own
 * Errata counted per day by kind, the weekly Claude-family message share from the daily usage store, and every version
 * of the routing card (PREFERENCES § Routing) the window's turns ran under. It carries counts and the routing card's
 * own text, the principal's guidance: never a prompt, an answer or a complaint's words.
 *
 * buildRouterPayload is the pure part: recorded days, markers, churn, Errata counts and usage rows in, the payload
 * out. projectRouter reads the sources and calls it. RouteLedger.ts is loaded lazily on every build, so an install
 * without it, or with no rows yet, answers a setup state instead of an error.
 *
 * Pulse ISA F54: a GET answers from a saved copy (lib/saved-copy.ts) that a Bun Worker (router.worker.ts) builds
 * through lib/worker-builder.ts, because the ledger read and the git walk behind the markers are synchronous. A copy
 * is fresh for five minutes and rebuilds stop ten minutes after the last request. The markers do not depend on the
 * window, so one marker computation (sharedMarkers) serves every window for one fresh window.
 */
import { join } from "node:path"
import { readJsonlCached } from "../lib/jsonl-window"
import { etagMatches, etagOf, SavedCopies } from "../lib/saved-copy"
import { workerBuilder, type WorkerBuilder } from "../lib/worker-builder"
import { callerRefusedResponse, moduleCallerRefusal } from "../lib/module-caller"
import { dayKey, principalTimezone } from "../../TOOLS/lib/Timezone"
import { parseClaudeId } from "../../TOOLS/models"
import { ErrataStore } from "../../ERRATA/Store"
import { MACHINE_SOURCES, isPatch, type LedgerLine } from "../../ERRATA/Schema"
import { readFileSync } from "node:fs"
import { gunzipSync } from "node:zlib"
import { homedir } from "node:os"
import { obfuscation } from "../../TOOLS/Obfuscate"
import { CREDIT_UNREAD, antigravityChip, chipData, codexChip, creditChips, poolRows, teamChips, type ChipData } from "../../TOOLS/StatusLinePool"
import { readPoolSources } from "../../TOOLS/StatusLinePrivate"

// ── The shared contract of LIFEOS/ROUTER/RouteLedger.ts (Router ISA F39), mirrored so this module type-checks
// whether or not the ledger is installed. ──

export type Origin = "chosen" | "named" | "mandated" | "judge" | "mode"
export type Lab = "anthropic" | "openai" | "google" | "xai" | "local" | "unknown"
export interface RouteTurn {
  ts: string; day: string; session: string; idx: number; depth: "early" | "mid" | "late"
  substantive: boolean; main: string
  touched: { model: string; lab: Lab; origin: Origin }[]
  card: string
  reaction: "corrected" | "frustrated" | "praised" | "neutral" | "none"
  detector: string
  /** The Fable judge's score and hard flag, null when unscored (Router R399). */
  judge?: { score: number; hard: boolean } | null
}
export interface RouteDay {
  day: string; turns: number; substantive: number
  soloSubstantive: number; chosenSecondLab: number; forcedSecondLab: number; chosenAny: number
  models: Record<string, ModelOrigins>
  /** Hard turns, second minds and Fable pairings (Router R401, ISC-1161): judged and hard turns, hard turns a Google reasoning lane read and those the session chose, Fable turns and those with Neon or Carbon beside. */
  judged: number; hard: number; hardGoogle: number; hardGoogleChosen: number; fable: number; fableGoogle: number
  labeled: number; corrected: number; frustrated: number; praised: number
  cards: string[]
  /** Every model that worked that day, the main model included (Router ISA R386). */
  worked: WorkedModel[]
}
export interface WorkedModel { model: string; lab: Lab; turns: number; main: number }
/** A model's touched turns on a day; forced is split by why from Router R401 on (absent on older ledgers). */
export interface ModelOrigins { chosen: number; forced: number; named?: number; mandated?: number; judge?: number; mode?: number }
/** One model's touched turns in the window by why it was brought in (ISC-1161). */
export interface ModelOriginRow { model: string; chosen: number; named: number; mandated: number; judge: number; mode: number }
export interface RouteMarker { ts: string; day: string; kind: "card" | "registry" | "judge" | "mode"; label: string; commits: number }
export interface MarkerResult { markers: RouteMarker[]; churn: Record<string, number> }
/** The router mode in force (ISC-1139): its name, display label, ISO start time, optional reason, and plain-English explanation. */
export interface RouterMode { name: string; label: string; since: string; reason: string; why: string }
/** One version of PREFERENCES § Routing (Router ISA R389): the hash a route turn records for it, every hash its burst of commits left, and its text. */
export interface CardVersion { hash: string; hashes: string[]; ts: string; day: string; label: string; text: string; commits: number }
export type BucketUnit = "hour" | "day" | "week"
export interface RouteBucket { slot: string; turns: number; worked: WorkedModel[] }
export interface RouteLedgerApi {
  /** `now` is the clock the ledger counts days back from; a ledger older than that argument ignores it. */
  readTurns(sinceDays: number, now?: number): RouteTurn[]
  daily(turns: RouteTurn[]): RouteDay[]
  /** opts.now is the clock; any field left out is the ledger's default. A ledger older than that argument ignores it. */
  markers(sinceDays: number, opts?: { now?: number }): MarkerResult
  /** Who worked in each hour, day or week (Router R388). A ledger older than that has none, and the share chart falls back to days. */
  buckets?(turns: RouteTurn[], unit: BucketUnit, tz?: string): RouteBucket[]
  /** Every version of § Routing in force in the last N days, oldest first (Router R389). A ledger older than that has none, and the card panel says so. */
  cardVersions?(sinceDays: number, opts?: { now?: number }): CardVersion[]
  /** The router mode in force, or null with none on (ISC-1139). A ledger older than that has none. */
  routerMode?(): RouterMode | null
}

// ── The routing card's versions and what changed in each (Pulse ISA ISC-1133, Router ISA R389) ──

/** One run of words in a changed line: kept, added or taken out. */
export interface CardDiffWord { kind: "same" | "add" | "del"; run: string }
/** A line of a card diff: unchanged, folded unchanged lines, added, taken out, or edited word by word. */
export type CardDiffOp =
  | { kind: "same"; line: string }
  | { kind: "fold"; lines: number }
  | { kind: "add" | "del"; line: string }
  | { kind: "edit"; words: CardDiffWord[] }
/** A version of § Routing as the page shows it: its section, how many turns in the window ran under it, and what it changed. */
export interface CardView {
  hash: string; ts: string; day: string; label: string
  /** The § Routing section as this version left it: the principal's own guidance, the one prose field this route carries. */
  section: string
  /** How many commits made it (changes within six hours are one version, as they are one marker). */
  commits: number
  /** The version in force now. */
  current: boolean
  /** Turns in the window counted to this version, the substantive ones, and those with a second lab the session chose. */
  turns: number; substantive: number; chosenSecondLab: number
  /** Against the version before it; null for the oldest one shown when nothing older is known. */
  diff: CardDiffOp[] | null
}
/** One turn reduced to what the card panel counts. card is the hash of the version its session started under. */
export interface CardTurn { ts: string; day: string; card: string; substantive: boolean; chosenSecondLab: boolean }

/** The largest table an LCS may build; past it a line pair is shown as out and in, and a card as whole lines out and in. */
const LCS_CELLS = 250_000

/** The ops that turn a into b, by longest common subsequence after the common ends are set aside; null past LCS_CELLS. */
function lcsOps<T>(a: T[], b: T[]): { kind: "same" | "del" | "add"; v: T }[] | null {
  let p = 0
  while (p < a.length && p < b.length && a[p] === b[p]) p++
  let s = 0
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++
  const A = a.slice(p, a.length - s), B = b.slice(p, b.length - s)
  const n = A.length, m = B.length
  if ((n + 1) * (m + 1) > LCS_CELLS) return null
  const L: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i]![j] = A[i] === B[j] ? L[i + 1]![j + 1]! + 1 : Math.max(L[i + 1]![j]!, L[i]![j + 1]!)
  const out: { kind: "same" | "del" | "add"; v: T }[] = a.slice(0, p).map((v) => ({ kind: "same" as const, v }))
  let i = 0, j = 0
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push({ kind: "same", v: A[i]! }); i++; j++ }
    else if (L[i + 1]![j]! >= L[i]![j + 1]!) out.push({ kind: "del", v: A[i++]! })
    else out.push({ kind: "add", v: B[j++]! })
  }
  while (i < n) out.push({ kind: "del", v: A[i++]! })
  while (j < m) out.push({ kind: "add", v: B[j++]! })
  for (const v of a.slice(a.length - s)) out.push({ kind: "same", v })
  return out
}

/** Words, spaces and punctuation as separate tokens, so "planning." and "planning and review." share "planning". */
const tokens = (line: string): string[] => line.split(/(\s+|[.,;:!?()[\]"'“”‘’\x60*])/).filter(Boolean)

/** A line rewritten in place: its words diffed, or null when too little survives for an inline edit to read well. */
function wordEdit(before: string, after: string): CardDiffWord[] | null {
  const ops = lcsOps(tokens(before), tokens(after))
  if (!ops) return null
  const word = (o: { v: string }) => /\w/.test(o.v)
  const kept = ops.filter((o) => o.kind === "same" && word(o)).length
  const words = Math.max(1, ops.filter((o) => o.kind !== "add" && word(o)).length, ops.filter((o) => o.kind !== "del" && word(o)).length)
  if (kept / words < CARD_EDIT_KEEP) return null
  const out: CardDiffWord[] = []
  for (const o of ops) {
    const last = out[out.length - 1]
    if (last && last.kind === o.kind) last.run += o.v
    else out.push({ kind: o.kind, run: o.v })
  }
  return out
}

/** How much of a line must survive for a rewrite to show as one edited line rather than a line out and a line in. */
export const CARD_EDIT_KEEP = 0.4
/** Unchanged lines kept beside a change; longer unchanged runs fold. */
const CARD_CONTEXT = 1

/**
 * What changed from one version of the card to the next, line by line. Inside a block of changed lines each line taken
 * out is matched to the first line put in after the last match that keeps enough of its words, and shown word by word;
 * the rest are lines out, then lines in. Unchanged runs fold except the line beside each change. Pure.
 */
export function cardDiff(before: string, after: string): CardDiffOp[] {
  const lines = (t: string) => t.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim() !== "")
  const a = lines(before), b = lines(after)
  const ops = lcsOps(a, b) ?? [...a.map((v) => ({ kind: "del" as const, v })), ...b.map((v) => ({ kind: "add" as const, v }))]
  const raw: CardDiffOp[] = []
  for (let k = 0; k < ops.length;) {
    if (ops[k]!.kind === "same") { raw.push({ kind: "same", line: ops[k]!.v }); k++; continue }
    const dels: string[] = [], adds: string[] = []
    while (k < ops.length && ops[k]!.kind !== "same") { (ops[k]!.kind === "del" ? dels : adds).push(ops[k]!.v); k++ }
    let next = 0
    let unmatched: string[] = []
    for (const d of dels) {
      let hit = -1, words: CardDiffWord[] | null = null
      for (let j = next; j < adds.length; j++) { words = wordEdit(d, adds[j]!); if (words) { hit = j; break } }
      if (hit < 0 || !words) { unmatched.push(d); continue }
      for (const u of unmatched) raw.push({ kind: "del", line: u })
      unmatched = []
      for (const x of adds.slice(next, hit)) raw.push({ kind: "add", line: x })
      raw.push({ kind: "edit", words })
      next = hit + 1
    }
    for (const u of unmatched) raw.push({ kind: "del", line: u })
    for (const x of adds.slice(next)) raw.push({ kind: "add", line: x })
  }
  const near = raw.map((_, i) => raw.slice(Math.max(0, i - CARD_CONTEXT), i + CARD_CONTEXT + 1).some((o) => o.kind !== "same"))
  const out: CardDiffOp[] = []
  raw.forEach((o, i) => {
    if (o.kind !== "same" || near[i]) { out.push(o); return }
    const last = out[out.length - 1]
    if (last && last.kind === "fold") last.lines++
    else out.push({ kind: "fold", lines: 1 })
  })
  return out
}

/**
 * The versions the window's turns could have run under, newest first: the one in force when the window opened, any
 * older one a turn in the window is counted to, and every one after up to the window's last day (a commit stamped
 * after it is left out). A turn is counted to the latest version at or before it whose burst holds the hash its
 * session recorded, so a card put back to an earlier text never counts one turn twice. Each version carries its turn
 * counts in the window and its diff against the version before. Pure.
 */
export function cardViews(versions: CardVersion[], turns: CardTurn[], from: string, to: string): CardView[] {
  const sorted = [...versions].filter((v) => v.day <= to).sort((a, b) => a.ts.localeCompare(b.ts))
  const counts = sorted.map(() => ({ turns: 0, substantive: 0, chosenSecondLab: 0 }))
  for (const t of turns) {
    if (t.day < from || t.day > to) continue
    let k = -1
    sorted.forEach((v, i) => { if (v.ts <= t.ts && v.hashes.includes(t.card)) k = i })
    if (k < 0) k = sorted.findIndex((v) => v.hashes.includes(t.card))
    if (k < 0) continue
    const c = counts[k]!
    c.turns++
    if (t.substantive) { c.substantive++; if (t.chosenSecondLab) c.chosenSecondLab++ }
  }
  let start = 0
  sorted.forEach((v, i) => { if (v.day < from) start = i })
  counts.forEach((c, i) => { if (i < start && c.turns > 0) start = i })
  return sorted.slice(start).map((v, k) => {
    const i = start + k
    return {
      hash: v.hash, ts: v.ts, day: v.day, label: v.label, section: v.text, commits: v.commits, current: i === sorted.length - 1,
      ...counts[i]!, diff: i > 0 ? cardDiff(sorted[i - 1]!.text, v.text) : null,
    }
  }).reverse()
}

/** A card version is inside the contract: an 8-hex hash that its burst holds, a time, a day, a label, its text, a commit count. */
export function cardVersionProblem(v: unknown): string | null {
  const c = v as Partial<CardVersion> | null
  if (!c || typeof c !== "object") return "not an object"
  if (typeof c.hash !== "string" || !/^[0-9a-f]{8}$/.test(c.hash)) return "hash is not 8 hex digits"
  if (!Array.isArray(c.hashes) || !c.hashes.includes(c.hash) || !c.hashes.every((h) => typeof h === "string" && /^[0-9a-f]{8}$/.test(h))) return "hashes do not hold the hash"
  if (typeof c.ts !== "string" || Number.isNaN(Date.parse(c.ts))) return "ts is not a time"
  if (typeof c.day !== "string" || !DAY_RE.test(c.day)) return "day is not YYYY-MM-DD"
  if (typeof c.label !== "string") return "label is not text"
  if (typeof c.text !== "string") return "text is not text"
  if (!Number.isInteger(c.commits) || (c.commits as number) < 1) return "commits is not a count"
  return null
}

// ── Payload ──

export type ErrataKind = "complaint" | "correction" | "bug" | "praise"
export const ERRATA_KINDS: readonly ErrataKind[] = ["complaint", "correction", "bug", "praise"]
export type ErrataDay = { day: string } & Record<ErrataKind, number>

export type ClaudeFamily = "Fable" | "Opus" | "Sonnet" | "Haiku" | "Other"
export const CLAUDE_FAMILIES: readonly ClaudeFamily[] = ["Fable", "Opus", "Sonnet", "Haiku", "Other"]
export interface ClaudeWeek { week: string; messages: number; families: Record<ClaudeFamily, number> }
/** One usage-daily row as far as this module reads it: the day and messages per Claude model id. */
export interface UsageRow { date: string; models: Record<string, { messages: number }> }

export interface Interval { rate: number; lo: number; hi: number }
export interface Side {
  /** The calendar span this side covers, first and last day, both inclusive. */
  from: string; to: string
  /** True when the span is shorter than asked because the read did not reach back that far; the page says so. */
  shortened: boolean
  /** Recorded days inside the span. */
  days: number; turns: number; substantive: number
  chosenSecondLab: number; soloSubstantive: number; forcedSecondLab: number
  labeled: number; friction: number
  /** Wilson 95% interval of friction per 100 labelled turns; null with no labelled turn. */
  frictionInterval: Interval | null
  /** Hard turns, second minds and Fable pairings (Router R401, ISC-1161): judged and hard turns, hard turns a Google reasoning lane read and those the session chose, Fable turns and those with Neon or Carbon beside. */
  judged: number; hard: number; hardGoogle: number; hardGoogleChosen: number; fable: number; fableGoogle: number
}
export interface FrictionPoint { day: string; n: number; events: number; rate: number | null; lo: number | null; hi: number | null }

interface PoolAccount { name: string; access: string }
interface PlanPool extends PoolAccount {
  weeklyLeft: number | null; weeklyResetAt: number | null
  shortLeft: number | null; shortResetAt: number | null
}
interface TeamPool extends PoolAccount { spentCents: number | null; capCents: number | null }
interface CreditPool extends PoolAccount { usdLeft: number | null; expiresAt: number | null }
export type UsagePoolGroup =
  | { type: "claude" | "antigravity" | "chatgpt"; rows: PlanPool[] }
  | { type: "team"; rows: TeamPool[] }
  | { type: "credits"; rows: CreditPool[] }
export interface UsagePools { state: "ready" | "setup"; groups: UsagePoolGroup[] }

export interface RouterPayload {
  generatedAt: string
  state: "ready" | "setup"
  /** Why there is nothing to draw yet; null when ready. */
  setup: { reason: string } | null
/** recordedFrom and recordedTo are the first and last recorded days inside the window, where the axis starts and ends; null when the window holds no recorded day. */
  window: { kind: "days" | "card" | "all"; days: number; from: string; to: string; recordedFrom: string | null; recordedTo: string | null }
  /** Every day from the first recorded day in the window to the last, oldest first: the one time axis the lanes share. */
  axis: string[]
  /** Recorded days inside the window; a day with no rows is absent, never zeros. */
  days: RouteDay[]
  /** The recorded days of the RECENT_DAYS ending on the last recorded day, whatever the window: what the page reads "now" and its change from. */
  recent: RouteDay[]
  /** The span "now" covers: `days` days ending on `end`, the last recorded day. The same for every window. */
  now: { end: string; days: number }
  /** Routing changes dated after the last recorded day: they are listed, and drawn once their day is recorded. */
  pending: RouteMarker[]
  markers: RouteMarker[]
  /** Doctrine commits that are not routing markers, per day in the window. */
  churn: Record<string, number>
  /** The principal's own Errata per day in the window, counts only; a day with none is absent. */
  errata: ErrataDay[]
  headline: Side
  /** Each model's touched turns over the window's days by origin, in family order, models with none left out (ISC-1161). */
  origins: ModelOriginRow[]
  /** Corrected plus frustrated per 100 labelled turns, 7-day rolling, one point per axis day; null on a day with no rows. */
  friction: FrictionPoint[]
  /** Before and after the newest card marker: the BEFORE_DAYS days strictly before its day, and the days strictly after it. */
  comparison: { marker: RouteMarker; before: Side; after: Side } | null
  context: { routingMarkers: number; otherDoctrineCommits: number }
  /**
   * The share chart's own buckets (ISC-1127): by hour over the last 24 recorded hours, by day, or by Monday week, with
   * the routing changes placed on the same buckets. A bucket with no turn is absent from rows, never zeros.
   */
  share: { unit: BucketUnit; axis: string[]; rows: RouteBucket[]; markers: (RouteMarker & { slot: string })[]; thinBelow: number }
  /** Weeks with usage rows; axis is every Monday from the first of them to this week, so an empty week is a gap. */
  claudeShare: { label: "Claude models only"; axis: string[]; weeks: ClaudeWeek[]; markers: RouteMarker[] }
  /** The routing card (ISC-1133): every version the window's turns could have run under, newest first, with what each changed. */
  card: { versions: CardView[] }
  /** The router mode in force, or null with none on (ISC-1139). */
  mode: RouterMode | null
  /** Pool readings are attached at response time, when the Observer switch can be applied. */
  pools?: UsagePools
  /**
   * Present only while the route ledger was never set up: not installed, or installed with no turn anywhere in the
   * furthest reach a build reads (MAX_LOOKBACK days). A ledger that recorded turns before the window is set up and quiet,
   * and keeps the setup state without this field (Pulse ISA F67, ISC-1327).
   */
  configured?: false
  reason?: string
}

/** What the route answers before a window's first copy exists. */
export interface RouterBuilding { state: "building"; generatedAt: string }

export interface RouterInput {
  generatedAt: string
  today: string
  window: "days" | "card" | "all"
  /** For window "days": how many days. For "card" it is worked out from the newest card marker, for "all" from the first recorded day. */
  windowDays: number
  /** How the share chart buckets turns; "day" when left out. */
  unit?: BucketUnit
  /** The ledger's buckets in that unit; the recorded days stand in when left out. */
  buckets?: RouteBucket[]
  /** The principal's zone, for the hour a routing change landed in. */
  tz?: string
  /** Null when the ledger is not installed or holds no rows: the payload is the setup state. */
  setup: { reason: string } | null
  /** Recorded days read, which may reach before the window (rolling friction, the comparison). */
  days: RouteDay[]
  /** The first day the ledger read covers; null when it covers everything the payload asks for. */
  readFrom: string | null
  markers: RouteMarker[]
  churn: Record<string, number>
  errata: ErrataDay[]
  usage: UsageRow[]
  /** The versions of § Routing over the marker span; none when the ledger has no cardVersions. */
  cards?: CardVersion[]
  /** Every turn read, reduced to its card and whether it was substantive with a chosen second lab. */
  cardTurns?: CardTurn[]
  /** The router mode in force, or null with none on (ISC-1139). */
  mode?: RouterMode | null
}

export const MAX_DAYS = 120
export const DEFAULT_DAYS = 30
/** The only day counts `days=` accepts. */
export const WINDOW_DAYS: readonly number[] = [14, 30, 90]
/** The furthest back "all" reads, in days. */
const MAX_LOOKBACK_DAYS = 400
/** The ranges the page offers (ISC-1127): each a span of days for the lanes and a unit for the share chart. */
export const RANGES: Record<string, RouterRequest> = {
  "24h": { window: "days", days: 2, unit: "hour" },
  "7d": { window: "days", days: 7, unit: "day" },
  "30d": { window: "days", days: 30, unit: "day" },
  "90d": { window: "days", days: 90, unit: "week" },
  all: { window: "all", days: MAX_LOOKBACK_DAYS, unit: "week" },
  card: { window: "card", days: 30, unit: "day" },
}
/** Below this many turns a bucket is too thin to read a share from: an hour, a day, a week. */
export const THIN_BELOW: Record<BucketUnit, number> = { hour: 5, day: 25, week: 50 }
/** How many hours the hourly chart covers, ending on the last recorded hour. */
export const HOURS_SHOWN = 24
const ROLLING_DAYS = 7
/** "Now" is the last 7 days and its change is against the 7 before, so every window carries the last 14. */
export const RECENT_DAYS = 14
export const NOW_DAYS = 7
/** Every window reads at least this far back, so "now" is worked out from the same days whichever window is asked for. */
export const NOW_READ_DAYS = 28

/**
 * The span "now" covers, from the recorded days of the NOW_READ_DAYS ending today: NOW_DAYS days ending on the last
 * recorded day, or half of what is recorded while that is younger than twice NOW_DAYS, so a change can be read from the first week on.
 */
export function nowSpanOf(sorted: RouteDay[], today: string): { end: string; days: number } {
  const base = sorted.filter((d) => d.day > addDays(today, -NOW_READ_DAYS) && d.day <= today)
  if (base.length === 0) return { end: today, days: NOW_DAYS }
  const end = base[base.length - 1].day
  const span = daysBetween(base[0].day, end) + 1
  return { end, days: Math.max(1, Math.min(NOW_DAYS, Math.floor(span / 2))) }
}
/** How far before the newest card marker the comparison's before side reaches. */
export const BEFORE_DAYS = 30
/** The furthest back one build reads the ledger; a before side beyond it is marked shortened, never cut silently. */
export const MAX_LOOKBACK = MAX_LOOKBACK_DAYS
const Z = 1.96

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

export function addDays(day: string, n: number): string {
  const t = Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10))) + n * 86_400_000
  return new Date(t).toISOString().slice(0, 10)
}

export function daysBetween(from: string, to: string): number {
  const ms = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)))
  return Math.round((ms(to) - ms(from)) / 86_400_000)
}

/** The Monday of the week a day falls in. */
export function weekOf(day: string): string {
  const dow = new Date(day + "T00:00:00Z").getUTCDay() // 0 Sunday
  return addDays(day, -((dow + 6) % 7))
}

/** Wilson score interval for k of n at 95%, as rates per 100; null when n is 0. */
export function wilson(k: number, n: number): Interval | null {
  if (n <= 0) return null
  const p = k / n
  const z2 = Z * Z
  const denom = 1 + z2 / n
  const center = (p + z2 / (2 * n)) / denom
  const half = (Z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom
  return { rate: p * 100, lo: Math.max(0, center - half) * 100, hi: Math.min(1, center + half) * 100 }
}

const SECOND_MIND_KEYS = ["judged", "hard", "hardGoogle", "hardGoogleChosen", "fable", "fableGoogle"] as const
const ORIGIN_KEYS = ["named", "mandated", "judge", "mode"] as const
/** The model families in the ledger's own order; the origin table follows it, so no count orders the rows. */
const FAMILY_ORDER = ["Fable", "Opus", "Sonnet", "Haiku", "Sol", "Astra", "Neon", "Carbon", "Argon", "Grok", "Other"]

/** Each model's touched turns over the given days by origin, in family order; a model with none is left out. */
export function modelOrigins(days: RouteDay[]): ModelOriginRow[] {
  const by = new Map<string, ModelOriginRow>()
  for (const d of days) {
    for (const [model, o] of Object.entries(d.models)) {
      const r = by.get(model) ?? { model, chosen: 0, named: 0, mandated: 0, judge: 0, mode: 0 }
      r.chosen += o.chosen
      for (const k of ORIGIN_KEYS) r[k] += o[k] ?? 0
      by.set(model, r)
    }
  }
  const rank = (m: string) => { const i = FAMILY_ORDER.indexOf(m); return i < 0 ? FAMILY_ORDER.length : i }
  return [...by.values()].filter((r) => r.chosen + r.named + r.mandated + r.judge + r.mode > 0).sort((a, b) => rank(a.model) - rank(b.model) || a.model.localeCompare(b.model))
}

/** The totals of the recorded days from `from` to `to`; `readFrom` cuts the span's start when the read began later. */
function side(sorted: RouteDay[], from: string, to: string, readFrom: string | null = null): Side {
  const start = readFrom && readFrom > from ? readFrom : from
  const s: Side = {
    from: start, to, shortened: start !== from,
    days: 0, turns: 0, substantive: 0, chosenSecondLab: 0, soloSubstantive: 0, forcedSecondLab: 0, labeled: 0, friction: 0, frictionInterval: null,
    judged: 0, hard: 0, hardGoogle: 0, hardGoogleChosen: 0, fable: 0, fableGoogle: 0,
  }
  for (const d of sorted) {
    if (d.day < start || d.day > to) continue
    s.days++
    s.turns += d.turns; s.substantive += d.substantive
    s.chosenSecondLab += d.chosenSecondLab; s.soloSubstantive += d.soloSubstantive; s.forcedSecondLab += d.forcedSecondLab
    s.labeled += d.labeled; s.friction += d.corrected + d.frustrated
    for (const k of SECOND_MIND_KEYS) s[k] += d[k] ?? 0
  }
  s.frictionInterval = wilson(s.friction, s.labeled)
  return s
}

/** Every Monday from `first` to the week holding `today`. */
export function weekAxis(first: string | null, today: string): string[] {
  if (!first) return []
  const out: string[] = []
  const last = weekOf(today)
  for (let w = weekOf(first); w <= last; w = addDays(w, 7)) out.push(w)
  return out
}

/** The window a request resolves to. A card marker dated after today is ignored, as if there were none. */
export function resolveWindow(window: "days" | "card" | "all", windowDays: number, today: string, card: RouteMarker | null, firstDay: string | null = null): { kind: "days" | "card" | "all"; days: number } {
  if (window === "all") return { kind: "all", days: Math.min(MAX_LOOKBACK, firstDay && firstDay <= today ? daysBetween(firstDay, today) + 1 : MAX_DAYS) }
  const asked = Math.min(MAX_DAYS, Math.max(1, Math.floor(windowDays)))
  if (window === "card" && card && card.day <= today) return { kind: "card", days: Math.min(MAX_DAYS, daysBetween(card.day, today) + 1) }
  return { kind: "days", days: asked }
}

const familyOf = (id: string): ClaudeFamily => {
  const tier = parseClaudeId(id)?.tier
  return tier ? ((tier.charAt(0).toUpperCase() + tier.slice(1)) as ClaudeFamily) : "Other"
}

/** Weekly Claude-family message counts, from the first recorded week; weeks are Mondays. */
export function claudeWeeks(rows: UsageRow[]): ClaudeWeek[] {
  const byWeek = new Map<string, ClaudeWeek>()
  for (const r of rows) {
    if (!r || typeof r.date !== "string" || !DAY_RE.test(r.date) || !r.models || typeof r.models !== "object") continue
    const week = weekOf(r.date)
    let w = byWeek.get(week)
    if (!w) { w = { week, messages: 0, families: { Fable: 0, Opus: 0, Sonnet: 0, Haiku: 0, Other: 0 } }; byWeek.set(week, w) }
    for (const [id, m] of Object.entries(r.models)) {
      const n = Number(m?.messages)
      if (!Number.isFinite(n) || n <= 0) continue
      w.families[familyOf(id)] += n
      w.messages += n
    }
  }
  return [...byWeek.values()].filter((w) => w.messages > 0).sort((a, b) => a.week.localeCompare(b.week))
}

/** The newest marker of kind card, or null. */
export function newestCard(markers: RouteMarker[]): RouteMarker | null {
  return [...markers].filter((m) => m.kind === "card").sort((a, b) => a.ts.localeCompare(b.ts)).at(-1) ?? null
}

/** An hour key moved by whole hours of the wall clock: "2026-11-30T23" plus one is "2026-12-01T00". */
export function shiftHour(key: string, n: number): string {
  const t = Date.UTC(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1, Number(key.slice(8, 10)), Number(key.slice(11, 13))) + n * 3_600_000
  const d = new Date(t)
  return d.toISOString().slice(0, 10) + "T" + String(d.getUTCHours()).padStart(2, "0")
}
const HOUR_RE = /^\d{4}-\d{2}-\d{2}T\d{2}$/

/** The hour a routing change landed in, in the principal's zone. */
export function hourOf(ts: string, tz: string): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ts)).map((p) => [p.type, p.value]))
  return parts.year + "-" + parts.month + "-" + parts.day + "T" + parts.hour
}

/** The share chart's buckets for the window: its axis, the buckets on it, the routing changes placed on them. Pure. */
function shareBuckets(input: RouterInput, windowDays: RouteDay[], dayAxis: string[], to: string): RouterPayload["share"] {
  const unit = input.unit ?? "day"
  const rows: RouteBucket[] = input.buckets ?? windowDays.map((d) => ({ slot: d.day, turns: d.turns, worked: d.worked }))
  let axis: string[]
  if (unit === "hour") {
    const hours = rows.map((r) => r.slot).filter((s) => HOUR_RE.test(s) && s.slice(0, 10) <= to).sort()
    const end = hours[hours.length - 1]
    axis = end ? Array.from({ length: HOURS_SHOWN }, (_, i) => shiftHour(end, i - (HOURS_SHOWN - 1))) : []
  } else if (unit === "week") {
    axis = dayAxis.length ? weekAxis(dayAxis[0], dayAxis[dayAxis.length - 1]) : []
  } else axis = dayAxis
  const on = new Set(axis)
  const tz = input.tz ?? "UTC"
  const slotOf = (m: RouteMarker): string => (unit === "hour" ? hourOf(m.ts, tz) : unit === "week" ? weekOf(m.day) : m.day)
  return {
    unit, axis,
    rows: rows.filter((r) => on.has(r.slot)).sort((a, b) => a.slot.localeCompare(b.slot)),
    markers: input.markers.map((m) => ({ ...m, slot: slotOf(m) })).filter((m) => on.has(m.slot)).sort((a, b) => a.ts.localeCompare(b.ts)),
    thinBelow: THIN_BELOW[unit],
  }
}

/** The payload, from what was read. Pure: the same input always gives the same output. */
export function buildRouterPayload(input: RouterInput): RouterPayload {
  // A marker dated after today (a commit stamped ahead of the clock) is never the newest card: the one before it is.
  const card = newestCard(input.markers.filter((m) => m.day <= input.today))
  const firstRecorded = [...input.days].map((d) => d.day).filter((d) => d <= input.today).sort()[0] ?? null
  const win = resolveWindow(input.window, input.windowDays, input.today, card, firstRecorded)
  const days = win.days
  const from = addDays(input.today, -(days - 1))
  const to = input.today
  const inWindow = (d: string) => d >= from && d <= to

  const sorted = [...input.days].sort((a, b) => a.day.localeCompare(b.day))
  const windowDays = sorted.filter((d) => inWindow(d.day))
  // The axis runs from the first recorded day to the last: the days before the record began, and today until the
  // nightly roll has written it, say nothing, so they are not drawn. A gap inside the record stays on the axis.
  const recordedFrom = windowDays[0]?.day ?? null
  const recordedTo = windowDays[windowDays.length - 1]?.day ?? null
  const axisFrom = recordedFrom ?? from
  const axisTo = recordedTo ?? to
  const axis = Array.from({ length: daysBetween(axisFrom, axisTo) + 1 }, (_, i) => addDays(axisFrom, i))
  const onAxis = (d: string) => d >= axisFrom && d <= axisTo
  const now = nowSpanOf(sorted, to)
  const byDay = new Map(sorted.map((d) => [d.day, d]))

  // A day with no rows has no friction: the rolling week never carries a rate into a day nothing was recorded on.
  const friction: FrictionPoint[] = axis.map((day) => {
    if (!byDay.has(day)) return { day, n: 0, events: 0, rate: null, lo: null, hi: null }
    let n = 0, events = 0
    for (let i = 0; i < ROLLING_DAYS; i++) {
      const d = byDay.get(addDays(day, -i))
      if (d) { n += d.labeled; events += d.corrected + d.frustrated }
    }
    const w = wilson(events, n)
    return { day, n, events, rate: w?.rate ?? null, lo: w?.lo ?? null, hi: w?.hi ?? null }
  })

  const markers = input.markers.filter((m) => onAxis(m.day)).sort((a, b) => a.ts.localeCompare(b.ts))
  const churn: Record<string, number> = {}
  for (const [day, n] of Object.entries(input.churn)) if (onAxis(day) && Number.isFinite(n) && n > 0) churn[day] = n

  const comparison = card && card.day <= to
    ? {
        marker: card,
        before: side(sorted, addDays(card.day, -BEFORE_DAYS), addDays(card.day, -1), input.readFrom),
        after: side(sorted, addDays(card.day, 1), to),
      }
    : null

  const share = shareBuckets(input, windowDays, axis, to)

  const weeks = claudeWeeks(input.usage)
  const firstWeek = weeks[0]?.week ?? null
  const errata = input.errata.filter((e) => onAxis(e.day)).sort((a, b) => a.day.localeCompare(b.day))

  return {
    generatedAt: input.generatedAt,
    state: input.setup ? "setup" : "ready",
    setup: input.setup,
    window: { kind: win.kind, days, from, to, recordedFrom, recordedTo },
    axis,
    days: windowDays,
    recent: sorted.filter((d) => d.day > addDays(now.end, -RECENT_DAYS) && d.day <= now.end),
    now,
    pending: input.markers.filter((m) => m.day > axisTo).sort((a, b) => a.ts.localeCompare(b.ts)),
    markers,
    churn,
    errata,
    headline: side(windowDays, from, to),
    origins: modelOrigins(windowDays),
    friction,
    comparison,
    context: { routingMarkers: markers.length, otherDoctrineCommits: Object.values(churn).reduce((a, b) => a + b, 0) },
    share,
    claudeShare: {
      label: "Claude models only",
      axis: weekAxis(firstWeek, input.today),
      weeks,
      markers: firstWeek ? input.markers.filter((m) => m.day >= firstWeek && m.day <= to).sort((a, b) => a.ts.localeCompare(b.ts)) : [],
    },
    // The list starts at the version in force on the first recorded day: a version that ended before the record began had no turn to count.
    card: { versions: cardViews(input.cards ?? [], input.cardTurns ?? [], [share.axis[0]?.slice(0, 10), recordedFrom ?? from].filter((d): d is string => !!d).sort()[0]!, to) },
    mode: parseRouterMode(input.mode),
  }
}

// ── Readers ──

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0
const LABS: readonly Lab[] = ["anthropic", "openai", "google", "xai", "local", "unknown"]
export const MODE_FIELD_MAX = 300
const MODE_FIELDS = ["name", "label", "since", "reason", "why"] as const

/** The router mode view inside the contract (ISC-1139), trimmed to its five fields, or null when absent or malformed. Pure. */
export function parseRouterMode(v: unknown): RouterMode | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null
  const r = v as Record<string, unknown>
  for (const k of MODE_FIELDS) {
    const s = r[k]
    if (typeof s !== "string" || s.length > MODE_FIELD_MAX) return null
  }
  const name = r.name as string
  const label = r.label as string
  const since = r.since as string
  const reason = r.reason as string
  const why = r.why as string
  if (!name.trim() || !label.trim() || !why.trim()) return null
  if (!/^\d{4}-\d{2}-\d{2}/.test(since) || Number.isNaN(Date.parse(since))) return null
  return { name, label, since, reason, why }
}

/** A RouteDay as the contract defines it, or a message naming what is wrong. */
export function routeDayProblem(d: unknown): string | null {
  if (!d || typeof d !== "object") return "not an object"
  const r = d as Record<string, unknown>
  if (typeof r.day !== "string" || !DAY_RE.test(r.day)) return "day is not YYYY-MM-DD"
  for (const k of ["turns", "substantive", "soloSubstantive", "chosenSecondLab", "forcedSecondLab", "chosenAny", "labeled", "corrected", "frustrated", "praised"]) {
    if (!isCount(r[k])) return k + " is not a count"
  }
  for (const k of SECOND_MIND_KEYS) if (r[k] !== undefined && !isCount(r[k])) return k + " is not a count"
  if (!r.models || typeof r.models !== "object") return "models is not an object"
  for (const [name, m] of Object.entries(r.models as Record<string, unknown>)) {
    const mm = m as Record<string, unknown> | null
    if (!mm || !isCount(mm.chosen) || !isCount(mm.forced)) return "models." + name + " is not { chosen, forced }"
    for (const k of ORIGIN_KEYS) if (mm[k] !== undefined && !isCount(mm[k])) return "models." + name + "." + k + " is not a count"
  }
  if (!Array.isArray(r.cards) || r.cards.some((c) => typeof c !== "string")) return "cards is not a list of strings"
  return workedProblem(r.worked)
}

export function routeMarkerProblem(m: unknown): string | null {
  if (!m || typeof m !== "object") return "not an object"
  const r = m as Record<string, unknown>
  if (typeof r.ts !== "string" || Number.isNaN(Date.parse(r.ts))) return "ts is not a time"
  if (typeof r.day !== "string" || !DAY_RE.test(r.day)) return "day is not YYYY-MM-DD"
  if (r.kind !== "card" && r.kind !== "registry" && r.kind !== "judge" && r.kind !== "mode") return "kind is not card, registry, judge or mode"
  if (typeof r.label !== "string") return "label is not text"
  if (!isCount(r.commits)) return "commits is not a count"
  return null
}

const BUCKET_RE = /^\d{4}-\d{2}-\d{2}(T\d{2})?$/
const workedProblem = (worked: unknown): string | null => {
  if (!Array.isArray(worked)) return "worked is not a list"
  for (const w of worked as unknown[]) {
    const ww = w as Record<string, unknown> | null
    if (!ww || typeof ww.model !== "string" || !LABS.includes(ww.lab as Lab) || !isCount(ww.turns) || !isCount(ww.main)) return "worked holds a row that is not { model, lab, turns, main }"
  }
  return null
}
/** A RouteBucket as the contract defines it, or a message naming what is wrong. */
export function bucketProblem(b: unknown): string | null {
  if (!b || typeof b !== "object") return "not an object"
  const r = b as Record<string, unknown>
  if (typeof r.slot !== "string" || !BUCKET_RE.test(r.slot)) return "slot is not a day or an hour"
  if (!isCount(r.turns)) return "turns is not a count"
  return workedProblem(r.worked)
}
const trimWorked = (w: WorkedModel): WorkedModel => ({ model: w.model, lab: w.lab, turns: w.turns, main: w.main })

/** Only the contract's fields, so nothing else a future ledger adds can reach the page. */
const trimDay = (d: RouteDay): RouteDay => ({
  day: d.day, turns: d.turns, substantive: d.substantive, soloSubstantive: d.soloSubstantive,
  chosenSecondLab: d.chosenSecondLab, forcedSecondLab: d.forcedSecondLab, chosenAny: d.chosenAny,
  models: Object.fromEntries(Object.entries(d.models).map(([k, v]) => [k, { chosen: v.chosen, forced: v.forced, named: v.named ?? 0, mandated: v.mandated ?? 0, judge: v.judge ?? 0, mode: v.mode ?? 0 }])),
  judged: d.judged ?? 0, hard: d.hard ?? 0, hardGoogle: d.hardGoogle ?? 0, hardGoogleChosen: d.hardGoogleChosen ?? 0, fable: d.fable ?? 0, fableGoogle: d.fableGoogle ?? 0,
  labeled: d.labeled, corrected: d.corrected, frustrated: d.frustrated, praised: d.praised, cards: [...d.cards],
  worked: d.worked.map(trimWorked),
})
const trimMarker = (m: RouteMarker): RouteMarker => ({ ts: m.ts, day: m.day, kind: m.kind, label: m.label, commits: m.commits })

const LEDGER_PATH = join(import.meta.dir, "..", "..", "ROUTER", "RouteLedger.ts")

/** RouteLedger.ts, or null when it is not installed. Any other load failure (a syntax error, a throw at load) is loud. */
export function loadRouteLedger(path: string = LEDGER_PATH): RouteLedgerApi | null {
  let mod: Partial<RouteLedgerApi>
  try {
    mod = require(path) as Partial<RouteLedgerApi>
  } catch (e) {
    const code = (e as { code?: string }).code
    const msg = e instanceof Error ? e.message : String(e)
    if (code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND" || /Cannot find module/.test(msg)) return null
    throw e
  }
  if (typeof mod.readTurns !== "function" || typeof mod.daily !== "function" || typeof mod.markers !== "function") return null
  return mod as RouteLedgerApi
}

/** The system this page is about: an erratum filed against another app or system is not counted. */
export const ERRATA_SYSTEM = "lifeos"

/**
 * The principal's own Errata about this system per day from fromDay to toDay, counts only. Reads the ledger's month
 * files from the window's first month on (later months too, because a patch can land after its month); never the
 * tenant files, which hold app users' rows. An entry whose latest status is "duplicate" is left out.
 */
export function readPrincipalErrata(fromDay: string, toDay: string, tz: string, store: ErrataStore = new ErrataStore()): ErrataDay[] {
  const firstMonth = addDays(fromDay, -1).slice(0, 7)
  const entries = new Map<string, { day: string; kind: ErrataKind; status: string }>()
  const patched = new Map<string, string>()
  for (const f of store.files()) {
    if (f.tenant || f.month < firstMonth) continue
    const buf = readFileSync(f.path)
    const text = f.gz ? gunzipSync(buf).toString("utf8") : buf.toString("utf8")
    for (const raw of text.split("\n")) {
      if (!raw.trim()) continue
      let line: LedgerLine
      try { line = JSON.parse(raw) as LedgerLine } catch { continue }
      if (!line || typeof line !== "object" || typeof line.id !== "string") continue
      if (isPatch(line)) {
        const status = (line.patch as { status?: unknown } | undefined)?.status
        if (typeof status === "string") patched.set(line.id, status) // files and lines are in write order: the last one wins
        continue
      }
      if (entries.has(line.id)) continue
      if (line.system !== ERRATA_SYSTEM) continue
      if (!(ERRATA_KINDS as readonly string[]).includes(line.kind)) continue
      if (MACHINE_SOURCES.has(line.source)) continue
      if (line.source !== "principal" && line.reporter?.role !== "principal") continue
      const day = dayKey(line.ts, tz)
      if (!day || day < fromDay || day > toDay) continue
      entries.set(line.id, { day, kind: line.kind as ErrataKind, status: String(line.status) })
    }
  }
  const counts = new Map<string, ErrataDay>()
  for (const [id, e] of entries) {
    if ((patched.get(id) ?? e.status) === "duplicate") continue
    let c = counts.get(e.day)
    if (!c) { c = { day: e.day, complaint: 0, correction: 0, bug: 0, praise: 0 }; counts.set(e.day, c) }
    c[e.kind]++
  }
  return [...counts.values()].sort((a, b) => a.day.localeCompare(b.day))
}

const USAGE_DAILY = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "LIFEOS", "MEMORY", "OBSERVABILITY", "usage-daily.jsonl")

export interface RouterRequest { window: "days" | "card" | "all"; days: number; unit?: BucketUnit }

export interface ProjectDeps {
  now?: number
  tz?: string
  loadLedger?: () => RouteLedgerApi | null
  errata?: (fromDay: string, toDay: string, tz: string) => ErrataDay[]
  usage?: () => UsageRow[]
  /** The marker memo; the module's own by default, so every window shares one computation. */
  markerMemo?: MarkerMemo
}

/** One marker computation, kept for MARKER_FRESH_MS and shared by every window (they all ask the same span). */
export interface MarkerMemo { key: string; at: number; value: MarkerResult | null }
const MARKER_FRESH_MS = 5 * 60_000
const moduleMarkerMemo: MarkerMemo = { key: "", at: 0, value: null }

/** The ledger's markers for `span` days back from `now`, from the memo while it is fresh. */
export function sharedMarkers(ledger: RouteLedgerApi, span: number, now: number, today: string, memo: MarkerMemo = moduleMarkerMemo): MarkerResult {
  const key = today + ":" + span
  if (memo.value && memo.key === key && now - memo.at >= 0 && now - memo.at < MARKER_FRESH_MS) return memo.value
  const m = ledger.markers(span, { now })
  if (!m || !Array.isArray(m.markers) || !m.churn || typeof m.churn !== "object") throw new Error("RouteLedger.markers returned no { markers, churn }")
  for (const mk of m.markers) {
    const p = routeMarkerProblem(mk)
    if (p) throw new Error("RouteLedger.markers returned a marker outside the contract: " + p)
  }
  const value: MarkerResult = {
    markers: m.markers.map(trimMarker),
    churn: Object.fromEntries(Object.entries(m.churn).filter(([d, n]) => DAY_RE.test(d) && isCount(n))),
  }
  memo.key = key; memo.at = now; memo.value = value
  return value
}

/** The card versions, kept as long as the markers and shared the same way (every window asks the same span). */
const moduleCardMemo: { key: string; at: number; value: CardVersion[] } = { key: "", at: 0, value: [] }

/** The ledger's versions of § Routing for `span` days back from `now`; none from a ledger that has no cardVersions. */
export function sharedCards(ledger: RouteLedgerApi, span: number, now: number, today: string): CardVersion[] {
  if (typeof ledger.cardVersions !== "function") return []
  const key = today + "|" + span
  if (moduleCardMemo.key === key && now - moduleCardMemo.at >= 0 && now - moduleCardMemo.at < MARKER_FRESH_MS) return moduleCardMemo.value
  const v = ledger.cardVersions(span, { now })
  if (!Array.isArray(v)) throw new Error("RouteLedger.cardVersions returned no list")
  for (const c of v) {
    const p = cardVersionProblem(c)
    if (p) throw new Error("RouteLedger.cardVersions returned a version outside the contract: " + p)
  }
  const value = v.map((c) => ({ hash: c.hash, hashes: [...c.hashes], ts: c.ts, day: c.day, label: c.label, text: c.text, commits: c.commits }))
  moduleCardMemo.key = key; moduleCardMemo.at = now; moduleCardMemo.value = value
  return value
}

/** Test hook: forget the shared markers and card versions. */
export function _resetMarkerMemo(): void { moduleMarkerMemo.key = ""; moduleMarkerMemo.at = 0; moduleMarkerMemo.value = null; moduleCardMemo.key = ""; moduleCardMemo.at = 0; moduleCardMemo.value = [] }

/** Reads every source for one request and returns the payload's JSON text. The single projection the worker and the in-thread fallback run. */
export function projectRouter(req: RouterRequest, deps: ProjectDeps = {}): string {
  const now = deps.now ?? Date.now()
  const tz = deps.tz ?? principalTimezone()
  const today = dayKey(now, tz) ?? new Date(now).toISOString().slice(0, 10)
  const usage = (deps.usage ?? (() => readJsonlCached(USAGE_DAILY) as UsageRow[]))()
  const firstUsage = usage.map((r) => r?.date).filter((d): d is string => typeof d === "string" && DAY_RE.test(d)).sort()[0]
  const ledger = (deps.loadLedger ?? loadRouteLedger)()

  let setup: { reason: string } | null = null
  let days: RouteDay[] = []
  let markers: RouteMarker[] = []
  let churn: Record<string, number> = {}
  let readFrom: string | null = null
  let card: RouteMarker | null = null
  let buckets: RouteBucket[] | undefined
  let cards: CardVersion[] = []
  let cardTurns: CardTurn[] = []
  let mode: RouterMode | null = null
  let neverSetUp = false
  if (!ledger) {
    setup = { reason: "The route ledger is not installed yet, so no turn has been recorded." }
    neverSetUp = true
  } else {
    // Markers reach back to the first usage week, so the long-history lane carries them too. The span does not
    // depend on the window, which is what lets one computation serve them all.
    const markerSpan = Math.min(MAX_LOOKBACK, Math.max(MAX_DAYS, firstUsage ? daysBetween(weekOf(firstUsage), today) + 1 : 0))
    const m = sharedMarkers(ledger, markerSpan, now, today, deps.markerMemo)
    markers = m.markers
    churn = m.churn
    // The whole span a read can reach, so a turn in the "all" range always finds its version.
    cards = sharedCards(ledger, MAX_LOOKBACK, now, today)
    if (typeof ledger.routerMode === "function") {
      try { mode = parseRouterMode(ledger.routerMode()) } catch { mode = null }
    }

    card = newestCard(markers.filter((m) => m.day <= today))
    const win = resolveWindow(req.window, req.days, today, card)
    const sinceCard = card && card.day <= today ? daysBetween(card.day, today) + 1 + BEFORE_DAYS : 0
    const want = req.window === "all" ? MAX_LOOKBACK : Math.max(win.days + ROLLING_DAYS, sinceCard, NOW_READ_DAYS)
    const lookback = Math.min(MAX_LOOKBACK, want)
    if (lookback < want) readFrom = addDays(today, -(lookback - 1))
    const turns = ledger.readTurns(lookback, now)
    cardTurns = turns.map((t) => ({ ts: t.ts, day: t.day, card: t.card, substantive: t.substantive, chosenSecondLab: t.touched.some((m) => m.lab !== "anthropic" && m.lab !== "unknown" && m.origin === "chosen") }))
    const read = ledger.daily(turns)
    const unit = req.unit ?? "day"
    if (unit !== "day" && typeof ledger.buckets === "function") {
      const b = ledger.buckets(turns, unit, tz)
      if (!Array.isArray(b)) throw new Error("RouteLedger.buckets returned no list")
      for (const x of b) {
        const p = bucketProblem(x)
        if (p) throw new Error("RouteLedger.buckets returned a bucket outside the contract: " + p)
      }
      buckets = b.map((x) => ({ slot: x.slot, turns: x.turns, worked: x.worked.map(trimWorked) }))
    }
    if (!Array.isArray(read)) throw new Error("RouteLedger.daily returned no list")
    for (const d of read) {
      const p = routeDayProblem(d)
      if (p) throw new Error("RouteLedger.daily returned a day outside the contract: " + p)
    }
    days = read.map(trimDay)
    if (days.length === 0) {
      setup = { reason: "The route ledger is installed but has recorded no turns yet. Its roll-up writes the first rows from your session transcripts." }
      // Quiet lately is not never set up: only a ledger with no turn in the whole reach a build can read has never recorded one.
      neverSetUp = (lookback >= MAX_LOOKBACK ? turns : ledger.readTurns(MAX_LOOKBACK, now)).length === 0
    }
  }

  const win = resolveWindow(req.window, req.days, today, card, days.map((d) => d.day).sort()[0] ?? null)
  const errata = (deps.errata ?? readPrincipalErrata)(addDays(today, -(win.days - 1)), today, tz)
  const payload = buildRouterPayload({
    generatedAt: new Date(now).toISOString(), today, window: req.window, windowDays: req.days,
    unit: req.unit, buckets, tz,
    setup, days, readFrom, markers, churn, errata, usage, cards, cardTurns, mode,
  })
  return JSON.stringify(neverSetUp && setup ? { ...payload, configured: false, reason: setup.reason } : payload)
}

// ── Module ──

const FRESH_MS = 5 * 60_000
const IDLE_MS = 10 * 60_000
const BUILD_TIMEOUT_MS = 120_000

export function start(): void {}
export function stop(): void {}
export function health(): { status: string } { return { status: "healthy" } }

export const liveRouter: WorkerBuilder<RouterRequest> = workerBuilder<RouterRequest>({
  label: "router",
  subject: "router projection",
  workerUrl: new URL("./router.worker.ts", import.meta.url).href,
  timeoutMs: BUILD_TIMEOUT_MS,
  inThread: (req) => projectRouter(req),
})

export const routerCopies = new SavedCopies({
  freshMs: FRESH_MS,
  idleMs: IDLE_MS,
  maxKeys: 6,
  onError: (key, error) => console.error("[router] rebuilding " + key + " failed, serving the last good copy: " + (error instanceof Error ? error.stack ?? error.message : String(error))),
})

/** The request a query string asks for: window=card, or days=14, 30 or 90 (default 30); null for anything else. */
export function parseRouterRequest(url: URL): RouterRequest | null {
  const range = url.searchParams.get("range")
  if (range !== null) return Object.prototype.hasOwnProperty.call(RANGES, range) ? { ...RANGES[range] } : null
  const win = url.searchParams.get("window")
  if (win === "card") return { window: "card", days: DEFAULT_DAYS }
  if (win !== null) return null
  const raw = url.searchParams.get("days")
  if (raw === null) return { window: "days", days: DEFAULT_DAYS }
  const days = /^\d+$/.test(raw) ? Number(raw) : NaN
  return WINDOW_DAYS.includes(days) ? { window: "days", days } : null
}

export interface RouterDeps {
  copies?: SavedCopies
  build?: (req: RouterRequest) => Promise<string>
  poolEnv?: Record<string, string | undefined>
  /** First builds that failed, per key, until a request has been told; the module's own by default. */
  failures?: Map<string, number>
}

export function usagePools(req: Request, env: Record<string, string | undefined>, now = Date.now()): UsagePools {
  const observer = new URL(req.url).searchParams.get("observer") === "1" || obfuscation({ env, now }).on
  const sources = readPoolSources(env, now)
  const account = (chip: ChipData, fallback: string): PoolAccount => ({
    name: observer && chip.name.includes("@") ? fallback : chip.name,
    access: chip.access ?? (chip.state === "stale" ? "Sign-in unverified" : "Signed in"),
  })
  const at = (inMs: number | null | undefined) => inMs == null ? null : now + inMs
  // The status line draws an unread reading grey (SubRouter ISA ISC-247). This page has no way to show a reading's
  // age, so an unread amount stays empty here rather than read as current.
  const read = (chip: ChipData) => chip.state !== "error" && chip.state !== "stale"
  const plan = (chip: ChipData, fallback: string): PlanPool => ({
    ...account(chip, fallback),
    weeklyLeft: read(chip) ? chip.leftWk ?? null : null,
    weeklyResetAt: chip.state === "error" ? null : at(chip.wkResetIn),
    shortLeft: read(chip) ? chip.leftFb ?? null : null,
    shortResetAt: chip.state === "error" ? null : at(chip.fbResetIn),
  })
  // An unread Codex or Antigravity row keeps the reset clocks this page showed before the status line kept old readings
  // (SubRouter ISA ISC-247): the weekly one for Codex, none for Antigravity.
  const unreadResets = (row: PlanPool, chip: ChipData, weekly: boolean): PlanPool =>
    read(chip) ? row : { ...row, shortResetAt: null, weeklyResetAt: weekly ? row.weeklyResetAt : null }
  const claude = poolRows(sources.state, sources.out).map((row) => plan(chipData(row, now, observer), "Claude Code"))
  const team = teamChips(sources, now, observer).map((chip): TeamPool => ({
    ...account(chip, "Team seat"),
    spentCents: chip.state === "stale" ? null : chip.spend?.usedCents ?? null,
    capCents: chip.state === "stale" ? null : chip.spend?.limitCents ?? null,
  }))
  const credits = creditChips(sources.credits ?? null, now, observer, sources.creditEmails).map((chip): CreditPool => ({
    ...account(chip, "Anthropic API"),
    usdLeft: chip.access === CREDIT_UNREAD ? null : chip.credit?.usdLeft ?? null,
    expiresAt: chip.access === CREDIT_UNREAD ? null : chip.credit?.expiresAt ?? null,
  }))
  const antigravity = antigravityChip(sources.antigravity ?? null, now, observer)
  const codex = codexChip(sources.codex ?? null, now, observer)
  const groups: UsagePoolGroup[] = []
  if (claude.length) groups.push({ type: "claude", rows: claude })
  if (team.length) groups.push({ type: "team", rows: team })
  if (credits.length) groups.push({ type: "credits", rows: credits })
  if (antigravity) groups.push({ type: "antigravity", rows: [unreadResets(plan(antigravity, "Antigravity"), antigravity, false)] })
  if (codex) groups.push({ type: "chatgpt", rows: [unreadResets(plan(codex, "Codex"), codex, true)] })
  return { state: groups.length ? "ready" : "setup", groups }
}

/** What a failed build tells the page. The error itself goes to Pulse's log. */
export const BUILD_FAILED = "The Router view could not be built just now. Pulse logged the reason; try again in a few minutes."
const firstBuildFailures = new Map<string, number>()

export async function handleRequest(req: Request, pathname: string, peerAddress?: string | null, deps: RouterDeps = {}): Promise<Response | null> {
  if (pathname !== "/api/router" && !pathname.startsWith("/api/router/")) return null
  const refusal = moduleCallerRefusal(req, peerAddress)
  if (refusal) return callerRefusedResponse(refusal)
  if (req.method !== "GET") return new Response("Method not allowed", { status: 405 })
  if (pathname === "/api/router/health") return Response.json(health())
  if (pathname !== "/api/router") return null
  const r = parseRouterRequest(new URL(req.url))
  if (!r) return Response.json({ error: "Ask for range=" + Object.keys(RANGES).join(", range=") + ", or days=14, 30 or 90, or window=card." }, { status: 400 })
  const copies = deps.copies ?? routerCopies
  const build = deps.build ?? ((q: RouterRequest) => liveRouter.build(q))
  const failures = deps.failures ?? firstBuildFailures
  const key = "router:" + r.window + ":" + r.days + ":" + (r.unit ?? "day")
  const failed = () => Response.json({ error: BUILD_FAILED }, { status: 500, headers: { "Cache-Control": "no-store" } })
  const report = (e: unknown) => console.error("[router] building " + key + " failed: " + (e instanceof Error ? e.stack ?? e.message : String(e)))
  if (!copies.has(key)) {
    // No copy yet: answer at once and build behind the answer. A first build that failed is told once, as a sentence.
    if (failures.has(key)) { failures.delete(key); return failed() }
    void copies.serve(key, () => build(r), req).catch((e) => { failures.set(key, Date.now()); report(e) })
    return Response.json({ state: "building", generatedAt: new Date().toISOString() } satisfies RouterBuilding, { status: 202, headers: { "Cache-Control": "no-store" } })
  }
  try {
    // History is shared. Pool readings and Observer mode can change between requests for that same history.
    const history = await copies.serve(key, () => build(r), new Request(req.url))
    const pools = usagePools(req, deps.poolEnv ?? process.env)
    const etag = etagOf(history.headers.get("etag") + JSON.stringify(pools))
    const headers = { ETag: etag, "Cache-Control": "private, no-cache" }
    if (etagMatches(req.headers.get("if-none-match"), etag)) return new Response(null, { status: 304, headers })
    return Response.json({ ...await history.json() as RouterPayload, pools }, { headers })
  } catch (e) {
    report(e)
    return failed()
  }
}

/** Test hook: drop the saved copies, the shared markers and the worker. */
export function _resetCache(): void {
  routerCopies.clear()
  firstBuildFailures.clear()
  _resetMarkerMemo()
  liveRouter.close()
}
