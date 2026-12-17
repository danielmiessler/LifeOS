import { appendFileSync, closeSync, fchmodSync, fstatSync, fsyncSync, openSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";
import { lifeosDir } from "./roster";
import { isRuling, type Ruling } from "./ruling";
import { PROOF_VERSION, deploymentSubject, matchesDeploy, validWalkRecord, writeViolation, type Deployment, type Walk } from "./close-proof";
import { readyToClose, proves, testPath, type Verification, verifyCommand, verifyLayout, type VerifyPlan } from "./verify";

export type Terminal = "merged" | "closed" | "skipped";
export type State = "triaged" | "awaiting-deploy" | "walk-queued" | "dispatched" | "verified" | "pr-open" | "blocked" | "split" | "held" | "parked" | "escalated" | Terminal;
export type Verdict = "take" | "verify" | "skip" | "split" | "blocked";
export type Outcome =
  | { type: "verification"; proof: Verification; nextRunId?: string }
  | { type: "pr-open"; prUrl: string; prHead?: string; reason?: string; partialChecks?: boolean; babysitLeaseMs?: number }
  | { type: "failed"; reason: string; prClosed?: boolean; transport?: boolean; escalate?: true }
  | { type: "parked"; question: string }
  | { type: Terminal };

export type Evidence = { command: string; output: string };
/** What the orchestrator requires on every take row. The ledger checks its shape, not its presence. */
export type TakeEvidence = { prSearch: Evidence; mainRead: Evidence; files: string[]; doneCheck: string; verifySource?: "explicit-pr"; verifyPlan?: VerifyPlan };
export type Route = { lane: string; tier: string; why: string };
export type Reconciled = "merged" | "closed" | "held" | "blocked";
export type Triage = {
  verdict: Verdict;
  reason?: string;
  attempt?: Evidence;
  evidence?: TakeEvidence;
  fixedBy?: string;
  verifyPr?: string;
  parts?: string[];
  opened?: string;
  rank?: number;
  override?: { reason: string; judged: Verdict };
};
/** `stackOn`: the open PR this run builds on top of; that PR's own reservation does not block it. */
type Dispatch = { runId: string; host: string; files: string[]; leaseMs: number; route?: Route; stackOn?: string; verifySha?: string; prRepair?: PrRepair; prDelta?: PrDelta };

/** Only identities go in the ledger. Review text and CI logs belong in the worker brief. */
export type PrRepair = { prUrl: string; head: string; branch: string; threadIds: string[]; checks: string[] };
export type PrDelta = Pick<PrRepair, "prUrl" | "head" | "branch"> & { name: string; reviewed: string[] };
type RequestedReview = { prUrl: string; head: string; round: number; action: "comment" | "request-review" };
export type DependencyPr = { prUrl: string; head: string; branch: string; files: string[] };

type QualityPlacement = { runId: string; host: string; head: string; baseSha: string };
type QualityChange = QualityPlacement | null | { escalate: string };

export type Attempt = Dispatch & {
  /** A detached gate run keeps the original build's checkout, lease and file reservations. */
  quality?: QualityPlacement & { retried?: true };
  /** Completed packages in plan order. runId names the current run until the last one settles. */
  packageRuns?: (Verification & { runId: string; packageDir: string })[];
  verification?: Verification;
  startedAt: number;
  leaseUntil: number;
  lastHeartbeatAt?: number;
  finishedAt?: number;
  outcome?: Outcome["type"] | "abandoned";
  babysitLeaseMs?: number;
  prUrl?: string;
  prHead?: string;
  partialChecks?: boolean;
  reason?: string;
  transport?: boolean;
  question?: string;
};

/** A reason the unit waits for the principal. Only a permit (refusal) or a resume (question) lifts it. */
export type Park = { kind: "refusal" | "question"; ref: string; reason: string; at: number; policy?: "close" };
export type Refusal = { action: string; target?: string; repo?: string; reason: string; at: number; permit?: { at: number; quote: string; source: string } };
export type Answer = { quote: string; source: string; at: number };

export type Note = { reason: string; question?: string; prUrl?: string; attempt?: Evidence };
export type Unit = {
  key: string;
  state: State;
  changedAt: number;
  triage: Triage & { at: number };
  attempts: Attempt[];
  /** A PR can predate its first Fleet run. Keep its reservation independent of repair history. */
  dependencyPr?: DependencyPr;
  requestedReviews?: RequestedReview[];
  /** The event order, even when triage and dispatch share a timestamp. */
  attemptsAtTriage?: number;
  /** Any attempt for the linked PR had partial coverage, even on another issue. */
  partialChecks?: true;
  parked?: Park[];
  refusals?: Record<string, Refusal>;
  answers?: Record<string, Answer>;
  deploy?: Deployment & { id: string; at: number };
  /** Keep the original question across note changes, retries and restarts, including pre-upgrade parks. */
  deployPrompt?: { ref: string; reason: string };
  deployHolds?: number;
  walk?: { slotId: string; record: Walk; at: number };
  note?: Note;
};

type Hold =
  | { type: "refuse"; fingerprint: string; action: string; target?: string; repo?: string; reason: string }
  | { type: "permit"; fingerprint: string; quote: string; source: string }
  | { type: "ask"; ref: string; reason: string; policy?: "close" }
  | { type: "resume"; ref: string; quote: string; source: string };

/** An omitted answer stays open for a person, even on the commit this repair just published. */
export function repairedOn(unit: Unit, prUrl: string, head: string) {
  const threads = new Set<string>(), checks = new Set<string>();
  for (const a of unit.attempts) {
    const r = a.prRepair;
    if (a.reason || r?.prUrl !== prUrl) continue;
    if (r.head === head || a.prHead === head) for (const id of r.threadIds) threads.add(id);
    if (r.head === head) for (const name of r.checks) checks.add(name);
  }
  return { threads, checks };
}

/** A delta blocks another placement unless all prior tries were transient and fewer than three ran. */
export function blockingDelta(unit: Unit, prUrl: string, head: string) {
  const tries = unit.attempts.filter(a => a.prDelta?.prUrl === prUrl && a.prDelta.head === head);
  if (tries.length < 3 && tries.every(a => a.reason?.startsWith("retry:"))) return undefined;
  return tries.at(-1);
}

/** A comment and a GitHub reviewer request for the same head share one round. */
export function countReviewCycles(unit: Unit, prUrl: string, includeStopped = false) {
  const repairs = unit.attempts.filter(a => (includeStopped || !a.reason) && a.prRepair?.prUrl === prUrl && a.prRepair.threadIds.length).length;
  const heads = new Set(unit.requestedReviews?.filter(r => r.prUrl === prUrl).map(r => r.head));
  return repairs + heads.size;
}

type Change =
  | Hold
  | { type: "adopt"; pr: DependencyPr }
  | { type: "request-review"; request: RequestedReview }
  | ({ type: "triage" } & Triage)
  | { type: "deploy"; sha: string; deploy: Deployment; id: string }
  | { type: "walk-violation"; id: string; slotId: string }
  | { type: "walk"; id: string; slotId: string; record: Walk }
  | { type: "confirm-link"; verifyPr: string; files: string[]; plan?: VerifyPlan }
  | ({ type: "dispatch" } & Dispatch)
  | { type: "heartbeat" | "reclaim"; runId: string }
  | { type: "quality"; runId: string; previous?: string; next: QualityChange }
  | { type: "abandon"; runId: string; reason: string }
  | { type: "finish"; runId: string; outcome: Outcome; verifyFormat?: "digest" | "fail-before" | "assertions" }
  | { type: "escalate"; reason: string }
  | ({ type: "reconcile"; to: Reconciled } & Omit<Note, "question">);
type Event = Change & { key: string; at: number };
type Units = Map<string, Unit>;
const MAX_OUTPUT_BYTES = 4096;
const verdicts: readonly string[] = ["take", "verify", "skip", "split", "blocked"];

function terminal(state: string): state is Terminal {
  return state === "merged" || state === "closed" || state === "skipped";
}

function required(value: string | undefined, name: string) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required`);
}

function checkEvidence(evidence: Evidence, name: string) {
  if (typeof evidence !== "object" || evidence === null) throw new Error(`Invalid ${name}`);
  required(evidence.command, "command");
  if (typeof evidence.output !== "string" || Buffer.byteLength(evidence.output) > MAX_OUTPUT_BYTES) {
    throw new Error(`Invalid ${name} output`);
  }
}

function checkVerifyPlan(files: string[], plan: VerifyPlan) {
  if (!/^[a-f0-9]{40}$/.test(plan.sha) || Object.keys(plan.targets).length !== files.length) throw new Error("Invalid verification plan");
  for (const file of files) verifyCommand(file, plan);
}

/** An older dispatch was instructed to run at the checkout root. Only retain compatible runs and proof. */
export function canKeepVerification(unit: Unit, plan: VerifyPlan): boolean {
  if (plan.close) return false;
  const attempt = unit.attempts.at(-1);
  if (attempt?.verifySha !== plan.sha || verifyLayout(plan).multiPackage) return false;
  if (unit.state === "dispatched") return Object.values(plan.targets).every(target => target.dir === ".");
  return unit.state === "verified" && !!attempt.verification && proves(unit.triage.evidence!.files, attempt.verification.checks, plan);
}

/** Leave the full diagnostic in the run folder. Also used for briefs replaying older ledger rows. */
export function failureSummary(reason: string): string {
  if (Buffer.byteLength(reason) <= MAX_OUTPUT_BYTES) return reason;
  const suffix = "… (see run notes)";
  const bytes = Buffer.alloc(MAX_OUTPUT_BYTES - Buffer.byteLength(suffix));
  const length = bytes.write(reason, "utf8");
  return bytes.toString("utf8", 0, length) + suffix;
}

function capped(evidence: Evidence): Evidence;
function capped(evidence: Evidence | undefined): Evidence | undefined;
function capped(evidence: Evidence | undefined) {
  if (!evidence || typeof evidence.output !== "string") return evidence;
  const bytes = Buffer.alloc(MAX_OUTPUT_BYTES);
  const length = bytes.write(evidence.output, "utf8");
  return { command: evidence.command, output: bytes.toString("utf8", 0, length) };
}

function normalizeFiles(files: string[]) {
  if (!Array.isArray(files)) throw new Error("files must be an array");
  const paths = new Set<string>();
  for (const file of files) {
    required(file, "file path");
    const path = file.replaceAll("\\", "/");
    if (/^(\/|[a-z]:)/i.test(path) || path.includes("\0") || path.split("/").includes("..")) {
      throw new Error("Invalid file path");
    }
    const normalized = posix.normalize(path).replace(/\/$/, "");
    if (normalized === ".") throw new Error("Invalid file path");
    paths.add(normalized);
  }
  return [...paths];
}

function inFlight(unit: Unit) {
  return unit.state === "dispatched" || unit.state === "pr-open";
}

function repoOf(key: string) {
  return key.split("#")[0].toLowerCase();
}

/** A dispatched run that parked on the principal and outlived its lease has stopped: it is due for recovery and reserves nothing. */
function parkedAndExpired(unit: Unit, at: number) {
  return unit.state === "dispatched" && Boolean(unit.parked?.length) && unit.attempts.at(-1)!.leaseUntil <= at;
}

function overlapping(units: Units, key: string, files: string[], at: number, stackOn?: string) {
  const repo = repoOf(key);
  const paths = new Set(files);
  return [...units.values()].filter(unit => {
    if (!inFlight(unit) || unit.triage.verdict === "verify" || repoOf(unit.key) !== repo || parkedAndExpired(unit, at)) return false;
    const reservation = unit.dependencyPr ?? unit.attempts.at(-1)!;
    if (stackOn !== undefined && unit.state === "pr-open" && reservation.prUrl === stackOn) return false;
    const reserved = reservation.files;
    return !paths.size || !reserved.length || reserved.some(file => paths.has(file));
  });
}

function unpark(unit: Unit, ref: string) {
  const rest = (unit.parked ?? []).filter(p => p.ref !== ref);
  if (rest.length) unit.parked = rest;
  else delete unit.parked;
}

/** A policy ask names a particular run and main commit. It cannot authorize or hold a later verification. */
function retireCloseAsk(unit: Unit) {
  for (const park of unit.parked ?? []) if (park.policy === "close") unpark(unit, park.ref);
}

/** Reclassify plans made before the assertion and browser eligibility checks. */
export function legacyClose(unit: Unit) {
  const close = unit.triage.evidence?.verifyPlan?.close;
  return !!close && close.proofVersion !== PROOF_VERSION;
}

function hold(unit: Unit, event: Hold & { at: number }, historical: boolean): Unit {
  const { at } = event;
  unit.changedAt = at;
  const park = (kind: Park["kind"], ref: string, reason: string) => {
    required(ref, "ref");
    required(reason, "reason");
    unit.parked = [...(unit.parked ?? []).filter(p => p.ref !== ref), { kind, ref, reason, at, ...(event.type === "ask" && event.policy && { policy: event.policy }) }];
  };
  if (event.type === "refuse") {
    required(event.action, "action");
    if (event.action === "close") retireCloseAsk(unit);
    park("refusal", event.fingerprint, event.reason);
    unit.refusals = { ...unit.refusals, [event.fingerprint]: { action: event.action, ...(event.target && { target: event.target }), ...(event.repo && { repo: event.repo }), reason: event.reason, at } };
  } else if (event.type === "permit") {
    const refusal = unit.refusals?.[event.fingerprint];
    if (!refusal) throw new Error(`${unit.key} has no refusal ${event.fingerprint}`);
    required(event.quote, "quote");
    required(event.source, "source");
    refusal.permit = { at, quote: event.quote, source: event.source };
    unpark(unit, event.fingerprint);
  } else if (event.type === "ask") {
    if (event.policy && (unit.state !== "verified" || (!historical && unit.triage.evidence?.verifyPlan?.close && !readyToClose(unit)))) throw new Error("Close requires a verified unit");
    park("question", event.ref, event.reason);
    if (unit.deployHolds && event.reason.startsWith(deploymentSubject(unit)))
      unit.deployPrompt = { ref: event.ref, reason: event.reason };
  } else {
    if (!unit.parked?.some(p => p.kind === "question" && p.ref === event.ref)) throw new Error(`${unit.key} is not waiting on ${event.ref}`);
    required(event.quote, "quote");
    required(event.source, "source");
    unit.answers = { ...unit.answers, [event.ref]: { quote: event.quote, source: event.source, at } };
    if (unit.deployHolds && event.ref === unit.deployPrompt?.ref) {
      if (/^(?:retry|try again(?: now)?|check the original build again)[.!]?$/i.test(event.quote.trim())) unit.deployHolds = 0;
      else {
        delete unit.deployHolds;
        unit.state = "escalated";
        unit.note = { reason: "Owner answered without requesting a deployment retry. Close manually." };
      }
    }
    unpark(unit, event.ref);
  }
  return unit;
}

function leaseEnd(at: number, duration: number) {
  if (!Number.isSafeInteger(duration) || duration <= 0 || !Number.isSafeInteger(at + duration)) {
    throw new Error("Invalid leaseMs");
  }
  return at + duration;
}

function checkRunId(unit: Unit, runId: string) {
  required(runId, "runId");
  if (unit.attempts.some(a => a.runId === runId || a.packageRuns?.some(r => r.runId === runId))) {
    throw new Error(`Duplicate runId ${runId}`);
  }
}

function apply(units: Units, event: Event, replay = false): Unit {
  const { key, at } = event;
  if (typeof key !== "string" || !/^[\w-]+\/[\w.-]+#[1-9]\d*$/.test(key)) throw new Error("Invalid issue key");
  if (!Number.isSafeInteger(at)) throw new Error("Invalid event time");
  const unit = units.get(key);
  if (unit && terminal(unit.state)) throw new Error(`${key} is terminal`);

  if (event.type === "adopt") {
    const { prUrl, head, branch, files } = event.pr;
    const [repo, number] = key.split("#");
    if (prUrl.toLowerCase() !== `https://github.com/${repo}/pull/${number}`.toLowerCase() || !/^[a-f0-9]{40}$/.test(head))
      throw new Error("Invalid dependency PR URL or head");
    required(branch, "PR branch");
    if (unit && (!unit.dependencyPr || (unit.state !== "held" && unit.state !== "pr-open")))
      throw new Error(`${key} cannot be adopted while ${unit.state}`);
    const next: Unit = {
      ...unit, key, state: "pr-open", changedAt: at, attempts: unit?.attempts ?? [],
      triage: unit?.triage ?? { verdict: "take", at, reason: "Adopted dependency update" },
      dependencyPr: { prUrl, head, branch, files: normalizeFiles(files) },
    };
    delete next.note;
    units.set(key, next);
    return next;
  }

  if (event.type === "triage") {
    if (unit?.dependencyPr) throw new Error("A dependency PR is not an issue");
    const { verdict, reason, attempt, evidence, fixedBy, verifyPr, parts, opened, rank, override } = event;
    if (!verdicts.includes(verdict)) throw new Error("Invalid verdict");
    if (verdict !== "take") required(reason, "reason");
    if (reason !== undefined && typeof reason !== "string") throw new Error("Invalid reason");
    if (verdict === "blocked" && !attempt) throw new Error("Blocked triage requires an attempt");
    if (attempt !== undefined) checkEvidence(attempt, "attempt");
    if (verdict === "verify") {
      const pr = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/[1-9]\d*$/.exec(verifyPr ?? "");
      if (!evidence || pr?.[1]?.toLowerCase() !== repoOf(key) || !evidence.files.every(testPath)) throw new Error("Invalid verification plan");
      if (evidence.verifyPlan) checkVerifyPlan(evidence.files, evidence.verifyPlan);
    }
    if (evidence !== undefined) {
      if (verdict !== "take" && verdict !== "verify") throw new Error("Only a take or verification carries evidence");
      checkEvidence(evidence.prSearch, "merged-PR search");
      checkEvidence(evidence.mainRead, "origin/main read");
      if (!normalizeFiles(evidence.files).length && verdict === "take") throw new Error("Take evidence names no files");
      required(evidence.doneCheck, "doneCheck");
    }
    if (verdict === "split" && (!Array.isArray(parts) || parts.length < 2)) throw new Error("Split triage requires at least two parts");
    if (parts !== undefined) parts.forEach(part => required(part, "part"));
    if (fixedBy !== undefined) required(fixedBy, "fixedBy");
    if (opened !== undefined && (typeof opened !== "string" || Number.isNaN(Date.parse(opened)))) throw new Error("Invalid opened time");
    if (rank !== undefined && (!Number.isSafeInteger(rank) || rank < 0)) throw new Error("Invalid rank");
    if (override !== undefined) {
      required(override.reason, "override reason");
      if (!verdicts.includes(override.judged)) throw new Error("Invalid judged verdict");
    }
    if (unit && inFlight(unit)) throw new Error(`${key} is in flight`);
    if (unit && (unit.state === "verified" || legacyClose(unit))) retireCloseAsk(unit);
    const close = evidence?.verifyPlan?.close;
    if (unit?.deployPrompt && (verifyPr !== unit.triage.verifyPr || close?.need === "manual"))
      unpark(unit, unit.deployPrompt.ref);
    const verificationState = close?.hold ? "held" : close?.need === "hosted-walk" ? "awaiting-deploy"
      : evidence?.files.length ? "triaged" : "blocked";
    const partialChecks = verifyPr && [...units.values()].some(u =>
      u.attempts.some(a => a.partialChecks && a.prUrl?.toLowerCase() === verifyPr.toLowerCase()));
    const next: Unit = {
      key,
      ...(partialChecks && { partialChecks: true as const }),
      ...(unit?.deployPrompt && verifyPr === unit.triage.verifyPr && { deployPrompt: unit.deployPrompt }),
      state: verdict === "verify" ? verificationState
        : verdict === "take" ? "triaged" : verdict === "skip" ? "skipped" : verdict,
      changedAt: at,
      ...(close?.hold && { note: { reason: "Deploy held: " + close.hold },
        ...((close.deploy || close.need === "hosted-walk") && close.need !== "manual" && { deployHolds: 1 + (verifyPr === unit?.triage.verifyPr ? unit?.deployHolds ?? 0 : 0) }) }),
      triage: { verdict, at, reason, attempt, evidence, fixedBy, verifyPr, parts, opened, rank, override },
      attempts: unit?.attempts ?? [],
      ...(unit?.requestedReviews && { requestedReviews: unit.requestedReviews }),
      attemptsAtTriage: unit?.attempts.length ?? 0,
      // A fresh verdict is about the code; what the principal refused, asked or answered still stands.
      ...(unit?.parked && { parked: unit.parked }),
      ...(unit?.refusals && { refusals: unit.refusals }),
      ...(unit?.answers && { answers: unit.answers }),
    };
    units.set(key, next);
    return next;
  }

  if (!unit) throw new Error(`No triage for ${key}`);
  if (event.type === "request-review") {
    const { prUrl, head, action, round } = event.request;
    const current = unit.dependencyPr ?? unit.attempts.at(-1);
    if (unit.state !== "pr-open" || !current || current.prUrl !== prUrl || !/^[a-f0-9]{40}$/.test(head) ||
        (unit.dependencyPr && unit.dependencyPr.head !== head) || (action !== "comment" && action !== "request-review"))
      throw new Error("Review request requires the unit's current open PR and head");
    const prior = unit.requestedReviews?.filter(r => r.prUrl === prUrl && r.head === head) ?? [];
    if (prior.some(r => r.action === action)) throw new Error(`Already requested review via ${action} for this head`);
    // Older ledgers counted stopped repairs in the round number.
    if (round !== (prior[0]?.round ?? countReviewCycles(unit, prUrl) + 1)
        && !(replay && !prior.length && round === countReviewCycles(unit, prUrl, true) + 1))
      throw new Error("Review round changed before request");
    (unit.requestedReviews ??= []).push(event.request);
    unit.changedAt = at;
    return unit;
  }
  const historical = replay && legacyClose(unit);
  if (event.type === "deploy") {
    const plan = unit.triage.evidence?.verifyPlan;
    const retry = unit.state === "held" && unit.deployHolds !== undefined && !unit.parked?.length;
    required(event.id, "deployment ID");
    // Old walk plans did not encode the requirement. A deploy before any test proof queued the walk.
    const legacyWalk = historical && (unit.state === "triaged" || (unit.state === "blocked" && !unit.triage.evidence?.files.length));
    if (unit.triage.verdict !== "verify" || !plan?.close || unit.deploy || plan.sha !== event.sha ||
        (historical ? event.deploy.fix !== plan.close.fix || !Array.isArray(event.deploy.checks) : !matchesDeploy(plan.close, event.deploy)) ||
        (!legacyWalk && !retry && unit.state !== (plan.close.need === "hosted-walk" ? "awaiting-deploy" : "verified"))) {
      throw new Error("Deployment does not match this verification");
    }
    unit.deploy = { ...event.deploy, id: event.id, at };
    delete unit.deployHolds;
    delete unit.note;
    unit.state = legacyWalk || plan.close.need === "hosted-walk" ? "walk-queued" : "verified";
    unit.changedAt = at;
    return unit;
  }
  if (event.type === "walk" || event.type === "walk-violation") {
    if (unit.state !== "walk-queued" || !unit.deploy || unit.deploy.id !== event.id || (unit.parked?.length && event.type === "walk") ||
        (!historical && unit.triage.evidence?.verifyPlan?.close?.need !== "hosted-walk")) throw new Error("No matching deployed walk");
    required(event.slotId, "Chrome slot ID");
    if (event.type === "walk-violation") {
      unit.state = "escalated";
      unit.note = { reason: "Walk write restrictions violated or unverifiable. Owner review required before a new walk." };
      unit.changedAt = at;
      return unit;
    }
    if (!validWalkRecord(event.record, unit.triage.evidence?.verifyPlan?.close?.walkWrites))
      throw new Error("Missing walk evidence or violation of read-only or staging write restrictions");
    unit.walk = { slotId: event.slotId, record: event.record, at };
    unit.state = event.record.passed ? "verified" : "blocked";
    if (!event.record.passed) unit.note = { reason: `Bug still present. Walk returned HTTP ${event.record.status}. Review the local walk record.` };
    unit.changedAt = at;
    return unit;
  }
  if (event.type === "confirm-link") {
    const { verdict, verifyPr, evidence } = unit.triage;
    if (verdict !== "verify" || verifyPr !== event.verifyPr || !evidence || evidence.files.length !== event.files.length ||
        !evidence.files.every((file, i) => event.files[i] === file)) throw new Error(`Verification plan changed for ${key}`);
    if (event.plan) {
      checkVerifyPlan(event.files, event.plan);
      if (!canKeepVerification(unit, event.plan)) throw new Error(`Verification plan changed for ${key}`);
      evidence.verifyPlan = event.plan;
    }
    evidence.verifySource = "explicit-pr";
    return unit;
  }
  if (event.type === "refuse" || event.type === "permit" || event.type === "ask" || event.type === "resume") return hold(unit, event, historical);
  if (event.type === "escalate") {
    if (inFlight(unit)) throw new Error(`${key} is in flight`);
    required(event.reason, "reason");
    unit.state = "escalated";
    delete unit.deployHolds;
    unit.changedAt = at;
    unit.note = { reason: event.reason };
    return unit;
  }
  if (event.type === "reconcile") {
    const { to, reason, prUrl, attempt } = event;
    if (to !== "merged" && to !== "closed" && to !== "held" && to !== "blocked") throw new Error("Invalid reconcile state");
    required(reason, "reason");
    if (prUrl !== undefined) required(prUrl, "prUrl");
    if (to === "blocked" && !attempt) throw new Error("Blocked reconcile requires an attempt");
    if (attempt !== undefined) checkEvidence(attempt, "attempt");
    const current = unit.attempts.at(-1);
    // GitHub moved the unit; the open attempt ends here whatever its lease says.
    if (current && inFlight(unit)) {
      current.outcome = to === "held" ? "abandoned" : to === "blocked" ? "failed" : to;
      current.finishedAt = at;
      current.reason = reason;
    }
    unit.state = to;
    if (to === "held" && reason.startsWith("Deploy held:")) unit.deployHolds = (unit.deployHolds ?? 0) + 1;
    else delete unit.deployHolds;
    if (to === "closed" || to === "held") retireCloseAsk(unit);
    unit.changedAt = at;
    unit.note = { reason, prUrl, attempt };
    return unit;
  }
  const { runId } = event;
  required(runId, "runId");
  if (event.type === "dispatch") {
    const { prRepair, prDelta } = event;
    const pr = prRepair ?? prDelta;
    if (pr) {
      const last = unit.dependencyPr ?? unit.attempts.at(-1);
      if (unit.state !== "pr-open" || last?.prUrl !== pr.prUrl || unit.triage.verdict !== "take")
        throw new Error("PR run requires the unit's current open PR");
      if (unit.dependencyPr && (unit.dependencyPr.head !== pr.head || unit.dependencyPr.branch !== pr.branch))
        throw new Error("Dependency PR changed before dispatch");
      required(pr.branch, "PR branch");
      if (!/^[a-f0-9]{40}$/.test(pr.head)) throw new Error("Invalid PR head");
      event.files = last.files;
    } else if (unit.state !== "triaged") throw new Error(`${key} cannot be dispatched while ${unit.state}`);
    if (prDelta) {
      if (prRepair) throw new Error("A delta review cannot also repair");
      required(prDelta.name, "delta reviewer");
      if (!prDelta.reviewed.length || !prDelta.reviewed.every(oid => /^[a-f0-9]{40}$/.test(oid) && oid !== prDelta.head))
        throw new Error("Invalid delta review commits");
      if (blockingDelta(unit, prDelta.prUrl, prDelta.head))
        throw new Error("Delta review already placed for this head");
    }
    if (prRepair) {
      if (!Array.isArray(prRepair.threadIds) || !Array.isArray(prRepair.checks) ||
          !(prRepair.threadIds.length || prRepair.checks.length))
        throw new Error("PR repair requires a head and findings");
      prRepair.threadIds.forEach(id => required(id, "thread ID"));
      prRepair.checks.forEach(name => required(name, "check name"));
      const done = repairedOn(unit, prRepair.prUrl, prRepair.head);
      if (prRepair.threadIds.some(id => done.threads.has(id)) || prRepair.checks.some(name => done.checks.has(name)))
        throw new Error("PR repair already placed for this head");
    }
    if (unit.parked?.length) throw new Error(`${key} is parked for the principal`);
    checkRunId(unit, runId);
    const { host, files, leaseMs, route, stackOn, verifySha } = event;
    if (unit.triage.verdict === "verify") {
      if (stackOn || !/^[a-f0-9]{40}$/.test(verifySha ?? "")) throw new Error("Verification requires origin/main only");
      const plan = unit.triage.evidence!.verifyPlan;
      if (plan && plan.sha !== verifySha) throw new Error("origin/main moved since verification planning");
    } else if (verifySha) throw new Error("Only verification can reserve a verification checkout");
    required(host, "host");
    if (stackOn !== undefined) required(stackOn, "stackOn");
    if (route !== undefined) {
      required(route.lane, "route lane");
      required(route.tier, "route tier");
      required(route.why, "route why");
    }
    const leaseUntil = leaseEnd(at, leaseMs);
    unit.attempts.push({ runId, host, files, leaseMs, startedAt: at, leaseUntil, ...(route && { route }), ...(stackOn && { stackOn }), ...(verifySha && { verifySha }), ...(prRepair && { prRepair }), ...(prDelta && { prDelta }) });
    unit.state = "dispatched";
    unit.changedAt = at;
    return unit;
  }

  const attempt = unit.attempts.at(-1);
  if (!attempt || attempt.runId !== runId || !inFlight(unit)) {
    throw new Error(`No current run ${runId} for ${key}`);
  }
  if (event.type === "abandon") {
    if (unit.state !== "dispatched") throw new Error("Cannot abandon an open PR");
    required(event.reason, "reason");
    attempt.outcome = "abandoned";
    attempt.finishedAt = at;
    attempt.reason = event.reason;
    unit.state = "triaged";
    unit.changedAt = at;
    return unit;
  }
  // A stale helper cannot renew itself. Only the collector reclaims a run after inspecting it.
  if (event.type !== "reclaim" && unit.state === "dispatched" && attempt.leaseUntil <= at) throw new Error(`No live lease for ${runId}`);
  if (event.type === "quality") {
    if (unit.state !== "dispatched" || unit.triage.verdict !== "take" || attempt.quality?.runId !== event.previous)
      throw new Error(`Quality run changed for ${key}`);
    const { next } = event;
    if (next === null) {
      if (!attempt.quality) throw new Error("No quality run to collect");
      delete attempt.quality;
    } else if ("escalate" in next) {
      if (!attempt.quality?.retried) throw new Error("Quality run has not been retried");
      required(next.escalate, "reason");
      attempt.reason = failureSummary(next.escalate);
      attempt.outcome = "failed";
      attempt.transport = true;
      attempt.finishedAt = unit.changedAt = at;
      unit.state = "escalated";
      unit.note = { reason: attempt.reason };
      return unit;
    } else {
      required(next.host, "quality host");
      if (!/^quality-[\w-]+$/.test(next.runId) || next.runId === event.previous || attempt.quality?.retried ||
          ![next.head, next.baseSha].every(sha => /^[a-f0-9]{40}$/.test(sha))) throw new Error("Invalid quality placement");
      attempt.quality = { ...next, ...(event.previous && { retried: true }) };
    }
  }
  if (event.type === "heartbeat" || event.type === "reclaim" || event.type === "quality") {
    attempt.leaseUntil = Math.max(attempt.leaseUntil, leaseEnd(at, attempt.babysitLeaseMs ?? attempt.leaseMs));
    attempt.lastHeartbeatAt = at;
    return unit;
  }
  if (event.type !== "finish") throw new Error("Unknown event type");
  const { outcome } = event;
  if (unit.triage.verdict === "verify" && outcome.type !== "verification") throw new Error("Verification requires a recorded result");
  if (outcome.type === "verification") {
    const { proof, nextRunId } = outcome;
    if (!attempt.verifySha || proof.sha !== attempt.verifySha || !Array.isArray(proof.checks)) throw new Error("Invalid verification result");
    for (const check of proof.checks) {
      checkEvidence(check, "test");
      if (check.before) checkEvidence(check.before, "reverse test");
    }
    const { files, verifyPlan: savedPlan } = unit.triage.evidence!;
    // Validate historical test runs against the fail-before rule without upgrading the stored plan.
    const verifyPlan: VerifyPlan | undefined = historical && savedPlan?.close && !savedPlan.close.need
      ? { ...savedPlan, close: { ...savedPlan.close, need: "fail-before" } } : savedPlan;
    const prior = attempt.packageRuns ?? [];
    const legacyRed = historical && event.verifyFormat === "fail-before";
    const layout = verifyPlan && verifyLayout(verifyPlan, files, prior.length);
    if (layout?.reason !== undefined) throw new Error(layout.reason);
    if (proof.status === "pass") {
      if ((event.verifyFormat === "fail-before" || event.verifyFormat === "assertions") && !verifyPlan?.close) throw new Error("Missing passing test evidence from a fail-before plan");
      if (!proves(layout?.files ?? files, proof.checks, verifyPlan, event.verifyFormat === undefined, legacyRed)) throw new Error("Missing passing test evidence");
    } else if (proof.status === "fail") {
      required(proof.reason, "verification failure");
    } else throw new Error("Invalid verification status");

    // One event records the checked package and reserves its successor. A stale collector
    // can neither launch a duplicate nor finish the unit with a prefix of the plan.
    const runs = layout?.multiPackage
      ? [...prior, { ...proof, runId, packageDir: layout.packageDir }] : undefined;
    if (nextRunId !== undefined) {
      if (!layout?.hasNext || !runs || proof.status !== "pass") throw new Error("Unexpected verification continuation");
      checkRunId(unit, nextRunId);
      attempt.leaseUntil = leaseEnd(at, attempt.leaseMs);
      attempt.packageRuns = runs;
      attempt.runId = nextRunId;
      unit.changedAt = at;
      return unit;
    }
    let aggregate = proof;
    if (runs && verifyPlan) {
      // Package order can differ from the original plan (A, B, A). Keep the
      // aggregate usable by the same ordered evidence check as a single run.
      const byCommand = new Map(runs.flatMap(r => r.checks).map(c => [c.command, c]));
      // Each package was validated above with its own format. A run can span an upgrade.
      const checks = files.flatMap(file => byCommand.get(verifyCommand(file, verifyPlan))
        ?? byCommand.get(verifyCommand(file, verifyPlan, "legacy")) ?? []);
      aggregate = { ...proof, checks };
    }
    if (proof.status === "pass") {
      if (layout?.hasNext || (runs && !proves(files, aggregate.checks, verifyPlan, true, legacyRed))) throw new Error("Missing package verification");
      unit.state = "verified";
    } else {
      unit.state = "blocked";
      unit.note = { reason: proof.reason!, attempt: proof.checks.find(c => c.exit !== 0) ?? proof.checks[0] };
    }
    if (runs) attempt.packageRuns = runs;
    attempt.verification = aggregate;
  } else if (terminal(outcome.type)) {
    unit.state = outcome.type;
  } else if (outcome.type === "pr-open") {
    if (unit.state === "pr-open") throw new Error("PR already open");
    required(outcome.prUrl, "prUrl");
    const pr = attempt.prRepair ?? attempt.prDelta;
    if (pr && outcome.prUrl !== pr.prUrl) throw new Error("PR run changed the PR");
    if (outcome.prHead !== undefined) {
      if (!/^[a-f0-9]{40}$/.test(outcome.prHead)) throw new Error("Invalid PR head");
      attempt.prHead = outcome.prHead;
    }
    if (outcome.reason) attempt.reason = failureSummary(outcome.reason);
    // Old finish events had no babysit lease. Reconcile them immediately on restart.
    attempt.leaseUntil = outcome.babysitLeaseMs === undefined ? at : leaseEnd(at, outcome.babysitLeaseMs);
    attempt.babysitLeaseMs = outcome.babysitLeaseMs;
    attempt.prUrl = outcome.prUrl;
    if (outcome.partialChecks) attempt.partialChecks = true;
    unit.state = "pr-open";
  } else if (outcome.type === "failed") {
    required(outcome.reason, "reason");
    // An open PR keeps its reservation: only a PR GitHub reports closed unmerged sends the unit back to triage.
    if (unit.state === "pr-open" && outcome.prClosed !== true) throw new Error("PR is still open; a babysit failure is not a finish");
    if (outcome.transport !== undefined && typeof outcome.transport !== "boolean") throw new Error("Invalid transport flag");
    attempt.reason = outcome.reason;
    if (outcome.transport) attempt.transport = true;
    if (outcome.escalate) {
      unit.state = "escalated";
      unit.note = { reason: attempt.reason, prUrl: attempt.prRepair?.prUrl };
    } else unit.state = "triaged";
  } else if (outcome.type === "parked") {
    if (unit.state !== "dispatched") throw new Error("Only a running attempt can park");
    required(outcome.question, "question");
    attempt.question = outcome.question;
    unit.state = "parked";
    unit.note = { reason: "the run asked a question", question: outcome.question };
  } else {
    throw new Error("Invalid outcome");
  }
  attempt.outcome = outcome.type;
  attempt.finishedAt = at;
  unit.changedAt = at;
  return unit;
}

type Options = { now?: () => number; onCorrupt?: (message: string) => void; babysitLeaseMs?: number };
export type DueUnit = Unit & { stale?: string; need?: "babysit" };

export class Ledger {
  private readonly now: () => number;
  private readonly onCorrupt: (message: string) => void;
  private readonly babysitLeaseMs: number;

  constructor(private readonly path: string, options: Options = {}) {
    this.now = options.now ?? Date.now;
    this.onCorrupt = options.onCorrupt ?? console.warn;
    this.babysitLeaseMs = options.babysitLeaseMs ?? 15 * 60_000;
  }

  private fold(contents: Buffer): Units {
    const units: Units = new Map();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let start = 0;
    for (let line = 1; start < contents.length; line++) {
      const newline = contents.indexOf(10, start);
      const end = newline === -1 ? contents.length : newline;
      try {
        const event: Event = JSON.parse(decoder.decode(contents.subarray(start, end)));
        if (event.type === "dispatch") {
          try {
            event.files = normalizeFiles(event.files);
          } catch {
            // Older ledgers accepted paths we now refuse. Never drop a reservation during replay.
            this.onCorrupt(`${this.path}:${line}: treating invalid file list as unknown`);
            event.files = [];
          }
        }
        apply(units, event, true);
      } catch (error) {
        this.onCorrupt(`${this.path}:${line}: skipping corrupt ledger line (${error})`);
      }
      start = end + 1;
    }
    // Fold the whole history first so later walk, approval and terminal events retain their original meaning.
    for (const unit of units.values()) {
      if (!legacyClose(unit) || terminal(unit.state) || inFlight(unit) || unit.note) continue;
      unit.state = "held";
      unit.note = { reason: "Legacy close plan needs re-verification under the current policy" };
    }
    return units;
  }

  private async locked<T>(action: (units: Units, fd: number, needsNewline: boolean) => T): Promise<T> {
    for (;;) {
      const lock = tryKernelLock(`${this.path}.lock`);
      if (lock.status === "unavailable") throw new Error(`Kernel lock unavailable for ${this.path}`);
      if (lock.status === "busy") {
        await Bun.sleep(5);
        continue;
      }
      try {
        const fd = openSync(this.path, "a+", 0o600);
        try {
          if ((fstatSync(fd).mode & 0o7777) !== 0o600) fchmodSync(fd, 0o600);
          const contents = readFileSync(fd);
          return action(this.fold(contents), fd, contents.length > 0 && contents.at(-1) !== 10);
        } finally {
          closeSync(fd);
        }
      } finally {
        lock.release();
      }
    }
  }

  private record(key: string, change: Change, expectedRun?: string) {
    return this.locked((units, fd, needsNewline) => {
      const event = { ...change, key, at: this.now() };
      if (event.type === "ask" && event.policy === "close") {
        const unit = units.get(key);
        if (!unit || !readyToClose(unit)) throw new Error("Close requires a verified unit and deployment");
      }
      if (event.type === "reconcile") {
        const unit = units.get(key);
        const current = unit?.state === "dispatched" ? unit.attempts.at(-1)!.runId : undefined;
        if (expectedRun !== current) throw new Error(`Dispatch changed for ${key} during reconciliation`);
      }
      if (event.type === "dispatch") {
        event.files = normalizeFiles(event.files);
        if (units.get(key)?.state === "triaged" && units.get(key)!.triage.verdict !== "verify") {
          const conflicts = overlapping(units, key, event.files, event.at, event.stackOn);
          if (conflicts.length) throw new Error(`File conflict with ${conflicts.map(u => u.key).join(", ")}`);
        }
      }
      const unit = apply(units, event);
      // Isolate a partial final record left by an interrupted writer without changing it.
      appendFileSync(fd, (needsNewline ? "\n" : "") + JSON.stringify(event) + "\n");
      fsyncSync(fd);
      return unit;
    });
  }

  adoptDependencyPr(key: string, pr: DependencyPr) {
    return this.record(key, { type: "adopt", pr });
  }

  reserveReview(key: string, request: RequestedReview) {
    return this.record(key, { type: "request-review", request });
  }

  triage(key: string, verdict: Verdict, details: Omit<Triage, "verdict"> = {}) {
    const { attempt, evidence } = details;
    return this.record(key, {
      type: "triage", verdict, ...details, attempt: capped(attempt),
      ...(evidence && {
        evidence: { ...evidence, prSearch: capped(evidence.prSearch), mainRead: capped(evidence.mainRead), files: normalizeFiles(evidence.files) },
      }),
    });
  }

  deployed(key: string, sha: string, deploy: Deployment) {
    return this.record(key, { type: "deploy", sha, deploy, id: crypto.randomUUID() });
  }

  flagWalk(key: string, id: string, slotId: string) {
    return this.record(key, { type: "walk-violation", id, slotId });
  }

  async recordWalk(key: string, id: string, slotId: string, record: Walk) {
    const { liveSlots, readSlots } = await import("./gates");
    if (!liveSlots(readSlots(), Date.now()).some(s =>
      s.id === slotId && s.name === "chrome" && s.owner === `fleet-walk:${key}:${id}`)) throw new Error("No matching Chrome slot");
    const unit = await this.get(key);
    if (writeViolation(record, unit?.triage.evidence?.verifyPlan?.close?.walkWrites)) {
      await this.flagWalk(key, id, slotId);
      throw new Error("Walk refused under read-only or staging write restrictions. Escalated to owner.");
    }
    return this.record(key, { type: "walk", id, slotId, record });
  }

  /** Record a one-time check of a legacy plan without resetting its dispatch, proof or failure. */
  confirmLink(key: string, verifyPr: string, files: string[], plan?: VerifyPlan) {
    return this.record(key, { type: "confirm-link", verifyPr, files, plan });
  }

  dispatch(key: string, { runId, host, files = [], leaseMs, route, stackOn, verifySha, prRepair, prDelta }: Omit<Dispatch, "files"> & { files?: string[] }) {
    return this.record(key, { type: "dispatch", runId, host, files, leaseMs, ...(route && { route }), ...(stackOn && { stackOn }), ...(verifySha && { verifySha }), ...(prRepair && { prRepair }), ...(prDelta && { prDelta }) });
  }

  escalate(key: string, reason: string) {
    return this.record(key, { type: "escalate", reason: failureSummary(reason) });
  }

  /** GitHub's view wins: issue closed, PR merged or closed by someone else, or a hold label. */
  reconcile(key: string, to: Reconciled, { reason, prUrl, attempt }: Omit<Note, "question">, expectedRun?: string) {
    return this.record(key, { type: "reconcile", to, reason, ...(prUrl && { prUrl }), ...(attempt && { attempt: capped(attempt) }) }, expectedRun);
  }

  heartbeat(key: string, runId: string) {
    return this.record(key, { type: "heartbeat", runId });
  }

  /** Compare the previous run under the ledger lock before launching a child or consuming its result. */
  quality(key: string, runId: string, previous: string | undefined, next: QualityChange) {
    return this.record(key, { type: "quality", runId, previous, next });
  }

  reclaim(key: string, runId: string) {
    return this.record(key, { type: "reclaim", runId });
  }

  abandon(key: string, runId: string, reason: string) {
    return this.record(key, { type: "abandon", runId, reason });
  }

  finish(key: string, runId: string, outcome: Outcome | Terminal) {
    if (typeof outcome === "string") outcome = { type: outcome };
    if (outcome.type === "failed") outcome = { ...outcome, reason: failureSummary(outcome.reason) };
    if (outcome.type === "pr-open") outcome = { ...outcome, babysitLeaseMs: outcome.babysitLeaseMs ?? this.babysitLeaseMs };
    return this.record(key, { type: "finish", runId, outcome, verifyFormat: outcome.type === "verification" ? "assertions" : undefined });
  }

  refuse(key: string, o: { fingerprint: string; action: string; target?: string; repo?: string; reason: string }) {
    return this.record(key, { type: "refuse", ...o });
  }

  /** Lift a refusal. Only a permit token from ruling.ts (the principal's verified yes to that action) is accepted. */
  async permit(key: string, ruling: Ruling) {
    if (!isRuling(ruling, "permit")) throw new Error("a permit needs the principal's verified approval from ruling.approvalFor");
    return this.record(key, { type: "permit", fingerprint: ruling.ref, quote: ruling.quote, source: ruling.source });
  }

  ask(key: string, ref: string, reason: string, policy?: "close") {
    return this.record(key, { type: "ask", ref, reason, policy });
  }

  /** Resume a question. Only an answer token from ruling.ts (the principal's verified words) is accepted. */
  async resume(key: string, ruling: Ruling) {
    if (!isRuling(ruling, "answer")) throw new Error("a resume needs the principal's verified answer from ruling.answerFor");
    return this.record(key, { type: "resume", ref: ruling.ref, quote: ruling.quote, source: ruling.source });
  }

  /**
   * The newest refusal of this action fingerprint in any unit, unless a permit at or after it exists. Reads without the
   * ledger lock or write access: appends are whole lines, and a torn last line is skipped like any corrupt one.
   */
  async refusal(fingerprint: string): Promise<{ key: string; action: string; reason: string; at: number } | null> {
    let contents: Buffer;
    try { contents = readFileSync(this.path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    let latest: { key: string; action: string; reason: string; at: number } | null = null;
    let permitted = -Infinity;
    for (const unit of this.fold(contents).values()) {
      const refusal = unit.refusals?.[fingerprint];
      if (!refusal) continue;
      if (!latest || refusal.at > latest.at) latest = { key: unit.key, action: refusal.action, reason: refusal.reason, at: refusal.at };
      if (refusal.permit) permitted = Math.max(permitted, refusal.permit.at);
    }
    return latest && permitted < latest.at ? latest : null;
  }

  /** Every unit, read like `refusal`: no lock and no write access, so a caller that only checks can run read-only. */
  peek(): Unit[] {
    let contents: Buffer;
    try { contents = readFileSync(this.path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    return [...this.fold(contents).values()];
  }

  due(now?: number): Promise<DueUnit[]> {
    return this.locked(units => {
      const at = now ?? this.now();
      const due: DueUnit[] = [];
      for (const unit of units.values()) {
        if (terminal(unit.state) || (unit.parked?.length && !parkedAndExpired(unit, at))) continue;
        if (!inFlight(unit)) {
          due.push(unit);
          continue;
        }
        const attempt = unit.attempts.at(-1);
        if (unit.state === "pr-open" && !attempt) due.push({ ...unit, need: "babysit" });
        else if (attempt && attempt.leaseUntil <= at) {
          due.push(unit.state === "pr-open" ? { ...unit, need: "babysit" } : { ...unit, stale: attempt.runId });
        }
      }
      return due;
    });
  }

  conflicts(keyOrRepo: string, files: string[] = []) {
    return this.locked(units => overlapping(units, keyOrRepo, normalizeFiles(files), this.now()));
  }

  list() {
    return this.locked(units => [...units.values()]);
  }

  get(key: string) {
    return this.locked(units => units.get(key));
  }
}

/** MEMORY/STATE/fleet/ledger.jsonl: the orchestrator's durable record of every unit of work. */
export const ledgerFile = (env: NodeJS.ProcessEnv = process.env) => env.FLEET_LEDGER ?? join(lifeosDir(env), "MEMORY", "STATE", "fleet", "ledger.jsonl");
