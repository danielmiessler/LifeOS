/**
 * Review — Pulse module for LifeOS's daily, weekly and monthly self-review.
 *
 *   GET  /api/review/detail/:id  one queue row's detail: current state, falsifier, first 8 evidence entries
 *                             and the count of the rest, history notes (fetched when Detail opens)
 *   GET  /api/review          open decisions, recent ones, instrument health, alarms, watches,
 *                             the latest scorecard and unlabeled items, each source with its as-of time,
 *                             plus the Upgrades queue (`queue`), every applied change (`applied`) and the
 *                             newest rejected and expired records (`closed`, `closed_total`)
 *   POST /api/review/decide   { id, decision: "y" | "n", note? }  the principal's yes or no
 *   POST /api/review/label    { id, right: boolean }               confirm or correct the detector
 *   GET  /api/review/complaints[?days=N]   where every complaint the principal made stands (Journey.ts), with the
 *                             stage order and the words each stage is shown under; a failed read answers an empty
 *                             Journey with an `error` line (Pulse ISA F64, ISC-1195)
 *   POST /api/review/complaints/verdict { id, fixed: boolean }  the principal's Fixed or Not fixed on one complaint
 *                             (Review ISA F22, ISC-259)
 *
 * A yes files one Upgrades record (the same path as `Review.ts decide`). Nothing else changes.
 * The queue is Review's queue: /upgrades folded into /review on 2026-10-10, and accept or reject on a
 * queue row still goes through /api/upgrades/:id/(accept|reject) in modules/upgrades.ts.
 * ISA: LIFEOS/REVIEW/ISA.md (maintainer-side, not shipped)
 */
import { callerRefusedResponse, moduleCallerRefusal } from "../lib/module-caller.ts"
import { appliedCut, decide, label, liveDeps, rollbackKey, SPECIFIC_METRICS, status, WATCH_REGISTER_DAYS } from "../../REVIEW/Review"
import { loadRecs, reviewDir } from "../../REVIEW/Store"
import { ERRATA_DIR } from "../../ERRATA/Store"
import { readRank, type RankFile } from "../../REVIEW/Rank"
import { detectorAgreement } from "../../REVIEW/Monthly"
import { expireSweep, listUpgrades, type UpgradeRecord } from "../../TOOLS/Upgrades"
import { listPending } from "./hypotheses"
import { dayKey } from "../../TOOLS/lib/Timezone"
import { proofState, readProofLog, type ProofLog, type ProofStateName } from "../../REVIEW/Proof"
import { journey as liveJourney, setVerdict as liveSetVerdict, zonedDayStart, STAGES, STAGE_LABEL, type Journey, type JourneyOpts, type Stage } from "../../REVIEW/Journey"
import { readStory, type StoryRead, type StoryRow } from "../../REVIEW/ComplaintStory"
import { principalTimezone } from "../../TOOLS/lib/Timezone"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export interface QueueItem {
  id: string                    // upgrade id, or "hyp:<slug>" for a pending deriver hypothesis
  source: string
  claim: string
  created: string
  confidence: number
  status: "recommended" | "accepted"
  target_surface: string
  expires_in_days: number | null
  evidence_count: number
  recommendation: string
  quote: string                 // coach only: the correction in the principal's words
  category: string              // coach only
  has_patch: boolean            // a pending healing fixture is attached (autonomous hypotheses only)
  patch_target: string | null   // the surface that patch targets; null when there is no patch
  proposed_patch: string        // the patch text, clipped; "" when there is none
  recurrence_count: number      // times the problem recurred: 1 = once (shown for coach rows)
  impact_rank: number | null    // 1 = highest impact in the hourly rank (Review ISA F16); null when unranked
  impact_why: string            // the rank's one-line reason; "" when unranked
  ledger_id: string | null      // the Ledger entry the record is tied to; null when none (and for hypotheses)
}

/** What a queue row's Detail shows, fetched when it opens so the list payload stays small. */
export interface QueueDetail {
  id: string
  current_state: string         // what happens today (records only; "" for a hypothesis)
  falsifier: string             // what would show the recommendation wrong (hypotheses only; "" for a record)
  evidence: string[]            // the first DETAIL_EVIDENCE_MAX entries
  evidence_more: number         // how many entries were left out
  notes: string[]               // the record's history notes, oldest first
  recommendation: string        // the full recommendation; the queue row carries it clipped
}
export const DETAIL_EVIDENCE_MAX = 8

/** A rejected or expired record: what it was, when it closed, and the note it closed with. */
export interface ClosedItem {
  id: string
  source: string
  claim: string
  created: string
  status: "rejected" | "expired"
  target_surface: string
  confidence: number
  quote: string
  category: string
  recurrence_count: number
  note: string                  // the record's last note, as stored
  reason: string                // why it closed, as one plain line: the reject reason, or what expired it
  closed_at: string | null      // when it closed (the time on its closing note); null when no note carries one
}

/** The closed list is the newest this many; `closed_total` carries the full count. */
export const CLOSED_CAP = 200
const PATCH_MAX = 8_000
const DETAIL_TEXT_MAX = 4_000
const DETAIL_NOTES_MAX = 60
/** The label an applied change older than the watch window carries when it never had a watch. */
export const NO_WATCH_OLD = "applied before watches"

export interface AppliedItem {
  id: string
  source: string
  claim: string
  created: string
  status: "applied" | "verified"
  ledger_id: string | null
  watch: { id: string; label: string; verdict: string } | null
  verdict_sentence: string      // the watch state as one plain sentence, with the number when there is one (ISC-89)
  verdict_kind: OutcomeKind     // the glance label shown before the sentence
  proof_state: ProofStateName   // whether a proof on its miss says it worked (ISC-1199)
  proof_reason: string          // why, in one line: what proved it, or what the proof still needs
}

/** A Review watch as status() returns it; `refs` lists the Upgrades record ids and Ledger ids it measures. */
export interface WatchLike {
  id: string; label?: string; refs?: string[]; result?: unknown
  cut?: string; days?: number; metrics?: Array<{ metric: string; args?: Record<string, string> }>; rollback_held?: string
}

const DAY_MS = 86_400_000
const byNewest = (a: { created: string }, b: { created: string }) => b.created.localeCompare(a.created)
/** Claims can hold a whole pasted report; the list shows the head and the record holds the rest. */
const clip = (s: string | undefined, max: number) => (s && s.length > max ? `${s.slice(0, max)}…` : s ?? "")

/** A record's claim as a page title: markdown markers removed, links reduced to their text (ISC-100). */
export function plainTitle(s: string | undefined): string {
  return (s ?? "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim()
}

/** A `recurred:` note is appended by CoachReview each time a fresh correction folds onto a record. */
export function recurrenceCount(r: UpgradeRecord): number {
  return 1 + (r.notes ?? []).filter((n) => /^recurred:/.test(n)).length
}

/**
 * Recommended and accepted records, plus pending deriver hypotheses as source=autonomous: the hourly rank's
 * records first in rank order with their reasons, every other one after them, newest first (ISC-114).
 */
export function buildQueue(records: UpgradeRecord[], hyps: ReturnType<typeof listPending>, now = Date.now(), rank: RankFile | null = null): QueueItem[] {
  const ranked = new Map((rank?.ranked ?? []).map((r, i) => [r.id, { n: i + 1, why: r.why }]))
  const fromRecord = (r: UpgradeRecord): QueueItem => {
    const exp = r.expires ? Date.parse(r.expires) : NaN
    return {
      id: r.id, source: r.source, claim: clip(plainTitle(r.claim), 400), created: r.created, confidence: r.confidence ?? 0.5,
      status: r.status as QueueItem["status"], target_surface: r.target_surface ?? "unknown",
      expires_in_days: r.status === "recommended" && exp > 0 ? Math.round((exp - now) / DAY_MS) : null,
      evidence_count: (r.evidence ?? []).length, recommendation: clip(r.recommendation, 600),
      quote: r.quote ?? "", category: r.category ?? "",
      has_patch: false, patch_target: null, proposed_patch: "", recurrence_count: recurrenceCount(r),
      ledger_id: r.ledger_id ?? null,
      impact_rank: r.status === "recommended" ? ranked.get(r.id)?.n ?? null : null, impact_why: r.status === "recommended" ? ranked.get(r.id)?.why ?? "" : "",
    }
  }
  const fromHypothesis = (h: (typeof hyps)[number]): QueueItem => ({
    id: `hyp:${h.slug}`, source: "autonomous", claim: clip(plainTitle(h.claim || h.slug), 400), created: h.generated, confidence: h.confidence,
    status: "recommended", target_surface: h.enforcement_surface || "context", expires_in_days: h.expires_in_days,
    evidence_count: h.evidence_signals.length, recommendation: clip(h.suggested_action, 600), quote: "", category: "",
    has_patch: !!h.has_patch, patch_target: h.has_patch ? h.enforcement_surface || "context" : null,
    proposed_patch: clip(h.proposed_patch, PATCH_MAX), recurrence_count: 1, ledger_id: null, impact_rank: null, impact_why: "",
  })
  return [
    ...records.filter((r) => r.status === "recommended" || r.status === "accepted").map(fromRecord),
    ...hyps.map(fromHypothesis),
  ].sort((a, b) => (a.impact_rank ?? Infinity) - (b.impact_rank ?? Infinity) || byNewest(a, b))
}

/** The detail of one queue row: a record by id, or a pending hypothesis as `hyp:<slug>`; null when neither exists. */
export function buildDetail(id: string, records: UpgradeRecord[], hyps: ReturnType<typeof listPending>): QueueDetail | null {
  const split = (all: string[]) => ({ evidence: all.slice(0, DETAIL_EVIDENCE_MAX).map((e) => clip(String(e), 400)), evidence_more: Math.max(0, all.length - DETAIL_EVIDENCE_MAX) })
  if (id.startsWith("hyp:")) {
    const h = hyps.find((x) => x.slug === id.slice(4))
    if (!h) return null
    return { id, current_state: "", falsifier: clip(h.falsifier, DETAIL_TEXT_MAX), ...split(h.evidence_signals ?? []), notes: [], recommendation: clip(h.suggested_action, DETAIL_TEXT_MAX) }
  }
  const r = records.find((x) => x.id === id)
  if (!r) return null
  return {
    id, current_state: clip(r.current_state, DETAIL_TEXT_MAX), falsifier: "", ...split(r.evidence ?? []),
    notes: (r.notes ?? []).slice(-DETAIL_NOTES_MAX).map((n) => clip(n, 400)),
    recommendation: clip(r.recommendation, DETAIL_TEXT_MAX),
  }
}

/** Rejected and expired records, newest first: at most `cap` of them, plus how many there are in all. */
export function buildClosed(records: UpgradeRecord[], cap = CLOSED_CAP): { items: ClosedItem[]; total: number } {
  const closed = records.filter((r) => r.status === "rejected" || r.status === "expired").sort(byNewest)
  const items = closed.slice(0, cap).map((r): ClosedItem => ({
    id: r.id, source: r.source, claim: clip(plainTitle(r.claim), 400), created: r.created, status: r.status as ClosedItem["status"],
    target_surface: r.target_surface ?? "unknown", confidence: r.confidence ?? 0.5, quote: r.quote ?? "", category: r.category ?? "",
    recurrence_count: recurrenceCount(r), note: clip((r.notes ?? []).at(-1), 300), ...closedReason(r),
  }))
  return { items, total: closed.length }
}

/** Reasons the stores write that mean nothing to a reader, mapped to what happened. */
const PLAIN_REASON: Record<string, string> = { "TTL sweep": "No decision before its time ran out." }

/**
 * Why a record closed and when (ISC-96), from its last note naming the closing status: "<ts> — rejected: <reason>"
 * or "<ts> — expired: <reason>". A leading date in the reason is dropped (the row shows when), whitespace runs fold
 * to one space, and a bare status reads as a sentence, so the row never shows a raw timestamp or an empty reason.
 */
export function closedReason(r: Pick<UpgradeRecord, "status" | "notes">): { reason: string; closed_at: string | null } {
  const status = r.status === "expired" ? "expired" : "rejected"
  const notes = r.notes ?? []
  const idx = notes.map((n) => new RegExp(`—\\s*${status}\\b`).test(n)).lastIndexOf(true)
  const note = idx >= 0 ? notes[idx] : undefined
  const m = note ? /^(\S+)\s+—\s*(?:rejected|expired)\b:?\s*([\s\S]*)$/.exec(note) : null
  const at = m && !Number.isNaN(Date.parse(m[1])) ? new Date(Date.parse(m[1])).toISOString() : null
  let text = (m?.[2] ?? "").replace(/\s+/g, " ").trim().replace(/^\d{4}-\d\d-\d\d(?:T[\d:.]+Z)?\s*/, "")
  // A reason written as its own note after the status change counts as the reason (ISC-96).
  if (!text && idx >= 0) {
    const later = notes.slice(idx + 1).find((n) => !/^\S+\s+—\s/.test(n) && n.trim())
    if (later) text = later.replace(/^[^:]{1,60}:\s*/, "").replace(/\s+/g, " ").trim()
  }
  text = PLAIN_REASON[text] ?? text
  if (!text) text = status === "rejected" ? "Rejected with no reason given." : "Expired with no decision."
  return { reason: clip(text.charAt(0).toUpperCase() + text.slice(1), 300), closed_at: at }
}

/** One line for a measured watch: an explicit verdict when the watch carries one, else each metric's state. */
export function watchVerdict(result: unknown): string {
  if (result == null) return "pending"
  const r = result as { verdict?: unknown; results?: Array<{ metric?: string; state?: string }> }
  if (typeof r.verdict === "string" && r.verdict) return r.verdict
  const parts = (r.results ?? []).filter((x) => x.metric && x.state).map((x) => `${x.metric} ${x.state}`)
  return parts.length ? parts.join(" · ") : "measured"
}

/** The state of an applied change's measurement, as verdictSentence reads it. */
export type WatchState =
  | { kind: "before-watches" }                 // applied more than WATCH_REGISTER_DAYS ago: never gets a watch
  | { kind: "unregistered" }                   // applied recently: the next daily run registers its watch
  | { kind: "watch"; watch: WatchLike; rollback_filed?: boolean }

interface MeasuredLike { metric?: string; args?: Record<string, string>; change_pct?: number | null; mde_pct?: number | null; state?: string }

/** A metric in plain words, as the subject of a sentence. */
function metricName(m: MeasuredLike): string {
  const a = m.args ?? {}
  switch (m.metric) {
    case "complaint_rate": return "Complaints"
    case "failure_rate": return "Detector failures"
    case "turn_corrections": return "Corrections"
    case "skill_complaint_rate": return a.skill ? `Complaints about ${a.skill}` : "Complaints about the skill"
    case "class_rate": return a.class ? `Failures of the ${a.class} kind` : "Failures of one kind"
    case "rule_breaks": return a.rule ? `Breaks of ${a.rule}` : "Rule breaks"
    default: { const t = String(m.metric ?? "the measure").replace(/_/g, " "); return t.charAt(0).toUpperCase() + t.slice(1) }
  }
}

const pctText = (n: number) => `${Math.round(Math.abs(n))}%`
const STATE_RANK: Record<string, number> = { up: 4, down: 4, underpowered: 3, "no-change": 2, "insufficient-data": 1 }

/**
 * One plain sentence for an applied change's watch (ISC-89): what moved and by how much, whether that is more than
 * noise, and what Review did about it. It reads the metric that says most about this change: a metric specific to it
 * (one skill, failure kind or rule) before a system-wide one, which moves with every other change in the window
 * (ISC-84), then a clear rise or fall before an underpowered or thin one. Never returns raw watch data (ISC-90).
 */
export function verdictSentence(s: WatchState, now = Date.now()): string {
  return watchOutcome(s, now).sentence
}

/**
 * What a reader takes from a watch at a glance, shown as a short label before the sentence: too early (not due),
 * overdue, unclear (moved within noise, too little data, no change, or a system-wide rate that counts every other
 * change too), helped and worse (a metric specific to the change moved), never measured, and no watch yet.
 */
export type OutcomeKind = "too-early" | "overdue" | "unclear" | "helped" | "worse" | "never-measured" | "no-watch-yet"

/** The outcome of an applied change's watch: its glance label and its one plain sentence (ISC-89). */
export function watchOutcome(s: WatchState, now = Date.now()): { kind: OutcomeKind; sentence: string } {
  if (s.kind === "before-watches") return { kind: "never-measured", sentence: "Applied before watches began, so it was never measured." }
  if (s.kind === "unregistered") return { kind: "no-watch-yet", sentence: "No watch; a proof on the complaint it answers decides whether it worked." }
  const w = s.watch
  if (w.result == null) {
    const due = w.cut && w.days ? Date.parse(w.cut) + w.days * DAY_MS : NaN
    if (Number.isNaN(due)) return { kind: "too-early", sentence: "Not measured yet." }
    // Format the due date in the configured local zone so the day matches the review schedule (public issue #2851).
    const day = dayKey(due) ?? new Date(due).toISOString().slice(0, 10)
    return due > now ? { kind: "too-early", sentence: `Not measured yet; due ${day}.` } : { kind: "overdue", sentence: `Overdue: due ${day} and still not measured.` }
  }
  const r = w.result as { verdict?: unknown; results?: MeasuredLike[] }
  const results = (r.results ?? []).filter((x) => x.metric && x.state)
  if (!results.length) {
    const v = typeof r.verdict === "string" ? r.verdict : ""
    const kind: OutcomeKind = /better/.test(v) ? "helped" : /worse/.test(v) ? "worse" : "unclear"
    return { kind, sentence: v ? `Measured: ${v}.` : "Measured, but no metric produced a result." }
  }
  const score = (x: MeasuredLike) => (SPECIFIC_METRICS.has(String(x.metric)) ? 10 : 0) + (STATE_RANK[String(x.state)] ?? 0)
  const lead = [...results].sort((a, b) => score(b) - score(a))[0]
  const name = metricName(lead)
  const specific = SPECIFIC_METRICS.has(String(lead.metric))
  const change = typeof lead.change_pct === "number" ? lead.change_pct : null
  const moved = change === null ? "" : `${change < 0 ? "fell" : "rose"} ${pctText(change)}`
  const span = w.days ? `those ${w.days} days` : "the window"
  const unclear = (sentence: string) => ({ kind: "unclear" as const, sentence })
  switch (lead.state) {
    case "insufficient-data": return unclear(moved
      ? `${name} ${moved}, but on too little data to trust the number.`
      : `Too little data on one side of the change to tell whether ${name.toLowerCase()} moved.`)
    case "no-change": return unclear(`${name} did not change.`)
    case "underpowered":
      return unclear(change === null ? `${name} moved too little to tell from noise.`
        : `${name} ${moved}, too small to tell from noise${typeof lead.mde_pct === "number" ? ` (±${pctText(lead.mde_pct)})` : ""}.`)
    case "down":
      return specific ? { kind: "helped", sentence: `${name} ${moved}.` }
        : unclear(`${name} ${moved} across all of LifeOS in ${span}, a rate that moves with every change, so it says nothing about this one.`)
    case "up":
      if (!specific) return unclear(`${name} ${moved} across all of LifeOS in ${span}, a rate that moves with every change, so it says nothing about this one.`)
      if (s.rollback_filed) return { kind: "worse", sentence: `${name} ${moved}; a rollback decision was filed.` }
      if (w.rollback_held) return { kind: "worse", sentence: `${name} ${moved}; a rollback decision is waiting for a free decision slot.` }
      return { kind: "worse", sentence: `${name} ${moved}; the next daily review files a rollback decision.` }
    default: return unclear(`${name}: ${lead.state}.`)
  }
}

/** The outcome of a watch as listed in /review's Watches section, with its rollback looked up in the recs. */
export function watchOutcomeFor(w: WatchLike, recs: Array<{ key?: string }> = [], now = Date.now()): { kind: OutcomeKind; sentence: string } {
  return watchOutcome({ kind: "watch", watch: w, rollback_filed: recs.some((r) => r.key === rollbackKey(w.id)) }, now)
}

/** The sentence alone for a listed watch. */
export function watchSentence(w: WatchLike, recs: Array<{ key?: string }> = [], now = Date.now()): string {
  return watchOutcomeFor(w, recs, now).sentence
}

/**
 * Applied and verified records, each with the first Review watch that names it exactly: one of the
 * watch's refs, or the watch id itself, equals the record id or its Ledger id (ISC-69). Labels and
 * substrings never match, so Ledger L-9 cannot take the verdict of a watch on L-90.
 * A record with no watch whose applied time is older than the 28-day registration window will never get
 * one (Review's daily run skips it), so it reads "applied before watches" (ISC-78); a recent one stays
 * null ("no watch") until the next daily run registers its watch.
 */
export function buildApplied(records: UpgradeRecord[], watches: WatchLike[], now = Date.now(), recs: Array<{ key?: string }> = [], proofs: ProofLog = {}): AppliedItem[] {
  return records
    .filter((r) => r.status === "applied" || r.status === "verified")
    .map((r): AppliedItem => {
      const keys = new Set([r.id, r.ledger_id].filter((k): k is string => !!k))
      const w = watches.find((x) => [x.id, ...(Array.isArray(x.refs) ? x.refs : [])].some((ref) => typeof ref === "string" && keys.has(ref)))
      const cut = Date.parse(appliedCut(r).cut)
      const tooOld = !w && cut < now - WATCH_REGISTER_DAYS * DAY_MS
      const outcome = w ? watchOutcomeFor(w, recs, now) : watchOutcome({ kind: tooOld ? "before-watches" : "unregistered" }, now)
      // Its proof state, read here from the same record and log Review reads, so a row never disagrees with Review (ISC-1199).
      const proof = proofState(r, proofs)
      return {
        id: r.id, source: r.source, claim: clip(plainTitle(r.claim), 400), created: r.created, status: r.status as AppliedItem["status"],
        ledger_id: r.ledger_id,
        watch: w ? { id: w.id, label: w.label ?? w.id, verdict: watchVerdict(w.result) }
          : tooOld ? { id: "", label: `No watch was registered for changes applied more than ${WATCH_REGISTER_DAYS} days ago`, verdict: NO_WATCH_OLD } : null,
        verdict_sentence: outcome.sentence, verdict_kind: outcome.kind,
        proof_state: proof.state, proof_reason: proof.reason,
      }
    })
    .sort(byNewest)
}

/**
 * The next time a five-field cron fires after `from`, in local time, for the subset Review's workflows use:
 * each field is a number or "*". Anything else (ranges, lists, steps) returns null rather than a wrong time.
 */
export function nextCronRun(cron: string, from: Date): string | null {
  const f = cron.trim().split(/\s+/)
  if (f.length !== 5 || !f.every((x) => x === "*" || /^\d+$/.test(x))) return null
  const [min, hour, dom, mon, dow] = f.map((x) => (x === "*" ? null : Number(x)))
  if (min === null || hour === null) return null
  for (let i = 0; i <= 366; i++) {
    const d = new Date(from.getFullYear(), from.getMonth(), from.getDate() + i, hour, min, 0, 0)
    if (d.getTime() <= from.getTime()) continue
    if (dom !== null && d.getDate() !== dom) continue
    if (mon !== null && d.getMonth() + 1 !== mon) continue
    if (dow !== null && d.getDay() !== dow % 7) continue
    return d.toISOString()
  }
  return null
}

/** Where Review's three scheduled workflows live; their cron lines are the one source for when each runs next. */
const WORKFLOW_DIR = join(import.meta.dir, "../../USER/WORKFLOWS")

/**
 * Whether the Workflows dispatcher, the one scheduled job that starts every scheduled workflow, is installed on this
 * machine. The review definitions ship with the system, but nothing fires them until the dispatcher exists, so a next
 * run is only promised when it does. A platform whose install this cannot see counts as installed: the page then reads as before.
 */
export function dispatcherInstalled(home: string = homedir(), platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "darwin") return existsSync(join(home, "Library", "LaunchAgents", "com.lifeos.workflows-dispatcher.plist"))
  if (platform === "linux") return existsSync(join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "systemd", "user", "com.lifeos.workflows-dispatcher.service"))
  return true
}

const cronOf = (yaml: string): string | null => /cron:\s*"([^"]+)"/.exec(yaml)?.[1] ?? null

/** The clock of the scheduled workflow that runs `name` as one of its steps; null when none does. */
export function parentCron(dir: string, name: string): string | null {
  let files: string[] = []
  try { files = readdirSync(dir).filter((f) => f.endsWith(".workflow.yaml")) } catch { return null }
  const step = new RegExp(`^\\s*workflow:\\s*["']?${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']?\\s*$`, "m")
  for (const f of files.sort()) {
    const yaml = readFileSync(join(dir, f), "utf8")
    if (!step.test(yaml)) continue
    const cron = cronOf(yaml)
    if (cron) return cron
  }
  return null
}

/** When the daily, weekly and monthly reviews run next, read from their workflow definitions; null when one is unreadable or nothing is installed to run it. */
export function nextRuns(now: Date, dir = WORKFLOW_DIR, installed: boolean = dispatcherInstalled()): Record<"daily" | "weekly" | "monthly", string | null> {
  if (!installed) return { daily: null, weekly: null, monthly: null }
  const one = (cadence: string) => {
    const file = join(dir, `review-${cadence}.workflow.yaml`)
    if (!existsSync(file)) return null
    // A review that runs as a member step of another workflow has no clock of its own: its next run is that
    // workflow's (review-daily runs inside the daily delta). Found by the step that names it, never by a hardcoded name.
    const cron = cronOf(readFileSync(file, "utf8")) ?? parentCron(dir, `review-${cadence}`)
    return cron ? nextCronRun(cron, now) : null
  }
  return { daily: one("daily"), weekly: one("weekly"), monthly: one("monthly") }
}

/** The two Journey calls the complaint routes make. The live module passes Journey.ts; tests pass fakes. */
export interface ComplaintDeps {
  journey: (opts: JourneyOpts) => Journey
  setVerdict: (id: string, fixed: boolean) => { ok: boolean; reason?: string }
  /** The window's story of primary problems (Review ISA ISC-816); never waits on the model. */
  story?: (spec: string, rows: StoryRow[]) => StoryRead
  /** Whether the Errata ledger was ever written (Pulse ISA F67); absent reads as written, so the routes answer as before. */
  recorded?: () => boolean
}
export const liveComplaintDeps: ComplaintDeps = { journey: liveJourney, setVerdict: liveSetVerdict, story: (spec, rows) => readStory(spec, rows), recorded: () => errataEverRecorded() }

// ── Never set up (Pulse ISA F67, ISC-1327) ──────────────────────────────────
// A source that was never set up answers configured:false with a plain reason beside its usual empty body, and only then;
// one that is set up and quiet (a ledger with nothing in the window, a Review store with no open decision) never does.

export const ERRATA_NOT_SET_UP = "No complaint has been recorded yet. Each complaint, correction and change you ask for lands here once the Errata ledger has its first entry."
export const REVIEW_NOT_SET_UP = "Review has not run yet. Its decisions, queue and instruments appear here after the first daily review or the first Upgrades record."

const LEDGER_MONTH = /^errata-\d{4}-\d{2}\.jsonl(?:\.gz)?$/

/** True once the Errata ledger has held a month file, current or archived: the ledger was set up, even when a window is empty. */
export function errataEverRecorded(dir: string = ERRATA_DIR): boolean {
  for (const d of [dir, join(dir, "archive")]) {
    let names: string[] = []
    try { names = readdirSync(d) } catch { continue }
    if (names.some((f) => LEDGER_MONTH.test(f))) return true
  }
  return false
}

/** True when Review was never set up: no Review pass ever wrote its store, and its queue has never held a record or hypothesis. */
export function reviewNeverSetUp(records: number, pending: number, dir: string = reviewDir()): boolean {
  return records === 0 && pending === 0 && !existsSync(dir)
}

/** The complaint routes' answer for a ledger never written: the usual empty body, marked never set up. */
function neverRecordedResponse(sub: string, opts: JourneyOpts): Response {
  const headers = { "cache-control": "no-store" }
  if (sub === "/complaints/story") return Response.json({ state: "failed", error: ERRATA_NOT_SET_UP, configured: false, reason: ERRATA_NOT_SET_UP }, { headers })
  const days = opts.days ?? (opts.since && opts.until ? Math.max(1, Math.round((opts.until.getTime() - opts.since.getTime()) / DAY_MS)) : COMPLAINT_DAYS)
  return Response.json({ ...emptyJourney(days), stages: stageList(), configured: false, reason: ERRATA_NOT_SET_UP }, { headers })
}

/** The window /errata reads when no `days` is asked for, and the widest one it may ask for. */
export const COMPLAINT_DAYS = 30
export const COMPLAINT_DAYS_MAX = 365
/** An erratum id: a letter or digit, then letters, digits, dashes, underscores, dots or colons, 96 characters at most. */
export const ERRATUM_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/

/** What /api/review/complaints answers: Journey's value, the stages in reading order with their words, and any read error. */
export interface ComplaintsPayload extends Journey {
  stages: Array<{ stage: Stage; label: string }>
  error?: string
}

/** The stages in the order a person reads the path, each with the words it is shown under. */
export function stageList(): ComplaintsPayload["stages"] {
  return STAGES.map((stage) => ({ stage, label: STAGE_LABEL[stage] }))
}

/** A Journey with no complaints in it: every stage at zero, no rates, no anger days, no rows. */
export function emptyJourney(days: number, now: Date = new Date()): Journey {
  const totals = Object.fromEntries(STAGES.map((s) => [s, 0])) as Record<Stage, number>
  return { as_of: now.toISOString(), window_days: days, total: 0, totals, answered_rate: null, fixed_rate: null, anger: [], rows: [] }
}

/** The window asked for: `days` absent is COMPLAINT_DAYS; a whole number from 1 to COMPLAINT_DAYS_MAX is used; anything else is null. */
export function complaintDays(raw: string | null): number | null {
  if (raw === null || raw === "") return COMPLAINT_DAYS
  if (!/^\d{1,3}$/.test(raw)) return null
  const n = Number(raw)
  return n >= 1 && n <= COMPLAINT_DAYS_MAX ? n : null
}

const DAY_SHAPE = /^\d{4}-\d{2}-\d{2}$/
const realDay = (s: string): boolean => DAY_SHAPE.test(s) && new Date(s + "T00:00:00Z").toISOString().slice(0, 10) === s

/** A window the complaint routes read, and the name its story is kept under. */
export interface ComplaintWindow { opts: JourneyOpts; spec: string }

/**
 * The window asked for (Review ISA ISC-815): `from` and `to` as calendar days in the principal's zone, the To day whole, at most
 * COMPLAINT_DAYS_MAX long and starting no later than today; else `days` back from now. Anything else says why it is refused.
 */
export function complaintWindow(q: URLSearchParams, tz: string = principalTimezone(), now: Date = new Date()): ComplaintWindow | { error: string } {
  const from = q.get("from"), to = q.get("to")
  if (from === null && to === null) {
    const days = complaintDays(q.get("days"))
    if (days === null) return { error: `days must be a whole number from 1 to ${COMPLAINT_DAYS_MAX}` }
    return { opts: { days }, spec: "d" + days }
  }
  if (!from || !to || !realDay(from) || !realDay(to)) return { error: "from and to must both be dates, YYYY-MM-DD" }
  const next = new Date(Date.parse(to + "T00:00:00Z") + DAY_MS).toISOString().slice(0, 10)
  const since = zonedDayStart(from, tz), until = zonedDayStart(next, tz) - 1
  if (since > until) return { error: "from must be on or before to" }
  if (since > now.getTime()) return { error: "from is after today" }
  if (until - since > COMPLAINT_DAYS_MAX * DAY_MS) return { error: `the range is at most ${COMPLAINT_DAYS_MAX} days` }
  return { opts: { since: new Date(since), until: new Date(until) }, spec: from + "_" + to }
}

/**
 * GET /api/review/complaints/story: the window's story of primary problems. 202 while the first one is written, 200 with
 * the story (marked stale while a newer one is written), 200 with the reason when writing failed.
 */
export function storyResponse(w: ComplaintWindow, deps: ComplaintDeps): Response {
  const headers = { "cache-control": "no-store" }
  try {
    const j = deps.journey({ ...w.opts, limit: 2000 })
    const read = (deps.story ?? liveComplaintDeps.story!)(w.spec, j.rows)
    return Response.json(read, { status: read.state === "building" ? 202 : 200, headers })
  } catch (e) {
    return Response.json({ state: "failed", error: String((e as Error)?.message ?? e).slice(0, 300) } satisfies StoryRead, { headers })
  }
}

/**
 * GET /api/review/complaints: Journey's value for the window. A journey() that throws still answers 200, with an empty
 * Journey and the error as one line, so /errata says what went wrong instead of waiting on a read that never comes.
 */
export function complaintsResponse(window: number | JourneyOpts, deps: ComplaintDeps, now: Date = new Date()): Response {
  const opts: JourneyOpts = typeof window === "number" ? { days: window } : window
  const days = opts.days ?? (opts.since && opts.until ? Math.max(1, Math.round((opts.until.getTime() - opts.since.getTime()) / DAY_MS)) : COMPLAINT_DAYS)
  try {
    // Every row of the window, so a stage filter on the page never comes up empty beside a non-zero total.
    const j = deps.journey({ ...opts, limit: 2000 })
    return Response.json({ ...j, stages: stageList() } satisfies ComplaintsPayload, { headers: { "cache-control": "no-store" } })
  } catch (e) {
    const error = String((e as Error)?.message ?? e).slice(0, 300)
    return Response.json({ ...emptyJourney(days, now), stages: stageList(), error } satisfies ComplaintsPayload, { headers: { "cache-control": "no-store" } })
  }
}

/**
 * POST /api/review/complaints/verdict: the principal's Fixed or Not fixed on one complaint, handed to setVerdict, the one
 * writer of a verdict (Journey.ts). A body without a well-formed id and a boolean `fixed` is 400 and settles nothing; a
 * verdict setVerdict declines is 409 with its reason; one that throws is 500 with the error.
 */
export async function verdictResponse(req: Request, deps: ComplaintDeps): Promise<Response> {
  const body = (await req.json().catch(() => null)) as { id?: unknown; fixed?: unknown } | null
  if (!body || typeof body.id !== "string" || !ERRATUM_ID.test(body.id) || typeof body.fixed !== "boolean") {
    return Response.json({ error: "id (an erratum id) and fixed:boolean required" }, { status: 400 })
  }
  try {
    const res = deps.setVerdict(body.id, body.fixed)
    if (!res.ok) return Response.json({ error: res.reason ?? "the verdict was not recorded" }, { status: 409 })
    return Response.json({ ok: true, id: body.id, verdict: body.fixed ? "fixed" : "not-fixed" })
  } catch (e) {
    return Response.json({ error: String((e as Error)?.message ?? e).slice(0, 300) }, { status: 500 })
  }
}

let cache: { at: number; body: unknown } | null = null
const TTL_MS = 60_000

export function start(): void {}
export function stop(): void {}
export function health(): { status: string } { return { status: "healthy" } }

export async function handleRequest(req: Request, pathname: string, peerAddress?: string | null, deps: ComplaintDeps = liveComplaintDeps): Promise<Response | null> {
  if (!pathname.startsWith("/api/review")) return null
  const refusal = moduleCallerRefusal(req, peerAddress)
  if (refusal) return callerRefusedResponse(refusal)
  const sub = pathname.replace(/^\/api\/review/, "") || "/"
  if (req.method === "GET" && (sub === "/complaints" || sub === "/complaints/story")) {
    const w = complaintWindow(new URL(req.url, "http://localhost").searchParams)
    if ("error" in w) return Response.json({ error: w.error }, { status: 400 })
    // A ledger never written is never set up; the model is never asked for a story of nothing.
    if (deps.recorded && !deps.recorded()) return neverRecordedResponse(sub, w.opts)
    return sub === "/complaints" ? complaintsResponse(w.opts, deps) : storyResponse(w, deps)
  }
  if (req.method === "POST" && sub === "/complaints/verdict") return verdictResponse(req, deps)
  if (req.method === "GET" && sub === "/") {
    if (!cache || Date.now() - cache.at > TTL_MS) cache = { at: Date.now(), body: status(liveDeps()) }
    // The queue is read fresh so an accept or reject on /api/upgrades shows on the next load.
    const base = cache.body as { watches?: WatchLike[] }
    try { expireSweep() } catch {}
    const records = listUpgrades()
    const pending = listPending()
    const closed = buildClosed(records)
    // Every rec, not just the recent ones status() lists, so a rollback filed long ago still reads as filed.
    const recs = loadRecs().recs
    const now = Date.now()
    return Response.json({
      ...base,
      watches: (base.watches ?? []).map((w) => { const o = watchOutcomeFor(w, recs, now); return { ...w, sentence: o.sentence, outcome: o.kind } }),
      queue: buildQueue(records, pending, now, readRank()), rank_as_of: readRank()?.ts ?? null, applied: buildApplied(records, base.watches ?? [], now, recs, readProofLog()),
      closed: closed.items, closed_total: closed.total, next_runs: nextRuns(new Date(now)),
      ...(reviewNeverSetUp(records.length, pending.length) ? { configured: false, reason: REVIEW_NOT_SET_UP } : {}),
    })
  }
  const detail = sub.match(/^\/detail\/([^/]+)$/)
  if (req.method === "GET" && detail) {
    const d = buildDetail(decodeURIComponent(detail[1]), listUpgrades(), listPending())
    return d ? Response.json(d) : Response.json({ error: "not_found" }, { status: 404 })
  }
  if (req.method === "POST" && sub === "/decide") {
    const body = (await req.json().catch(() => null)) as { id?: unknown; decision?: unknown; note?: unknown } | null
    if (!body || typeof body.id !== "string" || (body.decision !== "y" && body.decision !== "n")) return Response.json({ error: "id and decision y|n required" }, { status: 400 })
    try {
      const rec = decide(liveDeps(), body.id, body.decision === "y", typeof body.note === "string" ? body.note.slice(0, 500) : undefined)
      cache = null
      return Response.json({ ok: true, rec })
    } catch (e) { return Response.json({ error: String((e as Error).message ?? e) }, { status: 409 }) }
  }
  if (req.method === "POST" && sub === "/label") {
    const body = (await req.json().catch(() => null)) as { id?: unknown; right?: unknown } | null
    if (!body || typeof body.id !== "string" || typeof body.right !== "boolean") return Response.json({ error: "id and right:boolean required" }, { status: 400 })
    try {
      const batch = label(liveDeps(), body.id, body.right)
      cache = null
      return Response.json({ ok: true, agreement: detectorAgreement(batch) })
    } catch (e) { return Response.json({ error: String((e as Error).message ?? e) }, { status: 404 }) }
  }
  return null
}
