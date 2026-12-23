import { appendFileSync, closeSync, fchmodSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";
import { lifeosDir } from "./roster";
import { isRuling, type Ruling, squash } from "./ruling";
import { DEPLOY_HOLD_LIMIT, PROOF_VERSION, acceptedDeploy, confirmsDeploy, deploymentSubject, matchesDeploy, noDeployTarget, validWalkRecord, walkDeploy, writeViolation, type Deployment, type Walk } from "./close-proof";
import { readyToClose, proves, testPath, type Verification, verifyCommand, verifyLayout, type VerifyPlan } from "./verify";
import { BASE_MOVES } from "./fresh-base";
import { TRIAGE_CODE } from "./triage";
import { laneIdentity, laneLab } from "./lane-placement";
import { VENDOR_IDS } from "../jobs/codex-vendor";
import { SECOND_LOOK_LANES } from "./orchestrate-config";

export type Terminal = "merged" | "closed" | "skipped";
export type State = "triaged" | "batched" | "awaiting-deploy" | "walk-queued" | "dispatched" | "verified" | "pr-open" | "blocked" | "split" | "held" | "parked" | "escalated" | Terminal;
export type Verdict = "take" | "verify" | "skip" | "split" | "blocked";
export type Outcome =
  | { type: "verification"; proof: Verification; nextRunId?: string }
  | { type: "pr-open"; prUrl: string; prHead?: string; reason?: string; partialChecks?: boolean; babysitLeaseMs?: number; headReruns?: HeadRerun[]; builtBy?: string[] }
  | { type: "failed"; reason: string; prClosed?: boolean; transport?: boolean; escalate?: true | "advisor"; failedChecks?: Evidence[]; headReruns?: HeadRerun[] }
  /** `reason`: Fleet itself stopped a finished build, so its code carries to the next one. */
  | { type: "parked"; question: string; reason?: string }
  | { type: "retry-proof"; reason: string }
  | { type: Terminal };

export type Evidence = { command: string; output: string };
/** A check's head rerun: the test files that passed alone on the base, rerun alone on the change, and those that failed
 *  there; or why none ran. */
export type HeadRerun = { command: string; files: string[]; outcome: string; failing: string[]; ms: number } | { command: string; skipped: string };
/** What the orchestrator requires on every take row. The ledger checks its shape, not its presence. */
export type TakeEvidence = { prSearch: Evidence; mainRead: Evidence; files: string[]; doneCheck: string; doneCheckSource?: "drafted"; verifySource?: "explicit-pr"; verifyPlan?: VerifyPlan };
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
  batchable?: boolean;
  override?: { reason: string; judged: Verdict };
  /** The change judged: a merged PR at its merge commit, or a take's located files. An off-limits release binds to it. */
  change?: string;
  /** A blocked verdict has no take evidence, so replay needs the scope of its outstanding hold. */
  release?: ReleaseScope;
  /** The triage code this verdict was judged under. */
  code?: string;
};
/** `stackOn`: the open PR this run builds on top of; that PR's own reservation does not block it. */
type Dispatch = { runId: string; host: string; files: string[]; leaseMs: number; route?: Route; stackOn?: string; verifySha?: string; prRepair?: PrRepair; prDelta?: PrDelta; batchKeys?: string[] };

/**
 * Only identities go in the ledger. Review text and CI logs belong in the worker brief.
 * `queueChecks` names the repaired checks that failed in a merge queue run.
 */
/** `mergeIn`: the base branch commit a repair merges into the PR head, and the files that merge conflicts in. */
export type PrRepair = { prUrl: string; head: string; branch: string; threadIds: string[]; checks: string[]; queueChecks?: string[]; signatures?: string[]; /** The run whose blocking review this repairs. */ block?: string;
  mergeIn?: { tip: string; files: string[] } };
export type PrDelta = Pick<PrRepair, "prUrl" | "head" | "branch"> & { name: string; reviewed: string[]; model?: string };
type RequestedReview = { prUrl: string; head: string; round: number; action: "comment" | "request-review" };
/**
 * The one answer to a finding read from a review body or bot comment. `ref` is the rebuttal or follow-up issue URL.
 * A `pending` answer is reserved before its publication and confirms nothing until the post succeeds or is recovered.
 */
export type FindingAnswer = { prUrl: string; id: string; head: string; disposition: "fixed" | "rebutted" | "filed"; ref?: string; pending?: true };
/** `principal`: adopted on the principal's word rather than matched by `dependencyPrs`. Its unit may be keyed by its issue. */
/** `mac`: handed over by mac-finish. */
export type DependencyPr = { prUrl: string; head: string; branch: string; files: string[]; principal?: true; mac?: true };
/** A check that failed in a merge queue run. `notPr` is GitHub's evidence that the PR did not cause it. */
export type QueueCheck = { name: string; link?: string; id?: number; notPr?: string };
/** `checks` is set only when GitHub removed the head from the queue and lists the failing checks of that queue run. */
export type PrQueue = { prUrl: string; head: string; removedFor?: string; checks?: QueueCheck[]; conflict?: true };
/** A queue entry Fleet requested, recorded before the request. `rerun` names the queue checks it runs again. */
export type QueueEntry = { prUrl: string; head: string; queuedAt: number; rerun?: string[] };
/**
 * A merge queue hold Fleet placed itself: `base` while a required check fails on the base branch, `check` once a head's
 * reruns of a check are spent, `day` once the PR's queue entries in 24 hours are spent. `count` is the queue entries
 * behind the hold, `tip` the base commit read when it was placed, and `ref` the question this unit asked about it.
 */
export type QueueHold = { prUrl: string; head: string; kind: "base" | "check" | "day"; checks: string[]; count: number; reason: string;
  base?: string; tip?: string; ref?: string };

/** `baseMoves`: the runs before this one, in a row, whose verdict was discarded because the base moved. */
type QualityPlacement = { runId: string; host: string; head: string; baseSha: string; baseMoves?: number };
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
  /** Other lanes whose carried code is in the PR this run opened. */
  builtBy?: string[];
  partialChecks?: boolean;
  reason?: string;
  transport?: boolean;
  /** A delta review's answer when it blocked, kept whether or not its comment reached the PR. */
  blocked?: string;
  /** Each failed check's command and output tail, kept with a failed build. */
  failedChecks?: Evidence[];
  headReruns?: HeadRerun[];
  question?: string;
};

/** The change and off-limits files a release question asks about. Its answer releases nothing else. */
export type ReleaseScope = { change: string; files: string[] };
/**
 * `walk`: the question asks whether a walk that could not run may be retried.
 * `returned`: why a claim for the principal's machine gave it back. Never part of `reason`, which keys the answer.
 */
export type Park = { kind: "refusal" | "question"; ref: string; reason: string; at: number; policy?: "close"; release?: ReleaseScope; walk?: true; returned?: string };
/** The committed build behind a refused push. `files`: its off-limits paths, released ones included. `changed`: every path. */
export type PushHeld = { runId: string; files: string[]; changed: string[]; runDir: string; head: string; base: string; baseBranch: string; branch: string; patch: string };
/** `moved`: a mac-finish PR replaced the refused push. The action stays refused, but no longer holds the unit. */
export type Refusal = { action: string; target?: string; repo?: string; reason: string; at: number; permit?: { at: number; quote: string; source: string };
  held?: PushHeld; moved?: true };
export type MacKind = "triage" | "push" | "label";
/**
 * The latest claim of a unit for the principal's machine. `files` are all it reserves while live.
 * `asked` and `note`: what the claim took off the unit, put back when it ends without a PR.
 */
export type MacClaim = {
  kind: MacKind; files: string[]; lease: string; by: string; at: number; until: number; push?: PushHeld; asked?: Park[]; note?: Note;
  ended?: { at: number; how: "pr" | "released"; reason?: string; prUrl?: string };
};
export const macClaimed = (unit: Unit, at: number) => !!unit.mac && !unit.mac.ended && at < unit.mac.until;
/** A claim whose lease ran out with nothing yet put back. */
export const macLapsed = (unit: Unit, at: number) => !!unit.mac && !unit.mac.ended && at >= unit.mac.until;
/**
 * A refused build that waits for the principal's machine, claimed or lapsed. Fleet never re-triages or re-adopts it.
 * An ended claim never counts: a later hold on the unit is an ordinary one.
 */
export const macPush = (unit: Unit) => {
  const { mac } = unit;
  if (unit.state !== "held" || mac?.kind !== "push" || mac.ended) return false;
  const runId = mac.push!.runId;
  return unit.attempts.at(-1)?.runId === runId &&
    Object.values(unit.refusals ?? {}).some(r => r.action === "push" && !r.permit && r.held?.runId === runId);
};
/** Work the principal's machine finished: the PR it handed back, and the verification of that PR once it merges. */
export const macDone = (unit: Unit) => !!unit.dependencyPr?.mac ||
  (unit.mac?.ended?.how === "pr" && unit.triage.verifyPr === unit.mac.ended.prUrl);
/** `choice`: the listed option the caller read the quote as, when the quote does not name one itself. */
export type Answer = { quote: string; source: string; at: number; choice?: string; release?: ReleaseScope; walk?: true };
/** A question Fleet closed itself because it no longer applies, with why. */
export type Withdrawn = { ref: string; question: string; why: string; at: number; release?: ReleaseScope };
export const failBeforeRef = (key: string) => `fail-before:${key}`;
export const acceptTestRef = (key: string) => `accept-test:${key}`;

export type Note = {
  reason: string; question?: string; prUrl?: string; attempt?: Evidence;
  advisorEligible?: true;
  /** Only the owner can lift this escalation: their retry or a verified answer. Hold labels and fresh triage keep it. */
  needsOwner?: true;
};
export type Reconciliation = Omit<Note, "question"> & { queueSecondLook?: { sha?: string } };
type LookResult = { verdict: "APPROVE" | "busy" } | { verdict: "failed"; reason?: string } | { verdict: "defects"; findings: string[] };
type LookRun = { runId: string; lane: string; sha: string };
type LookJob = { prUrl: string; sha?: string; failures: number; run?: Omit<LookRun, "sha"> & { at: number }; findings?: string[]; unfiled?: string[] };
export type Unit = {
  key: string;
  state: State;
  changedAt: number;
  lastRetryAt?: number;
  triage: Triage & { at: number };
  retriageFailure?: { at: number; error: string; count: number };
  attempts: Attempt[];
  secondLookJob?: LookJob;
  /** `reason`: why the last run of a look that could not run failed. */
  secondLook?: { at: number; lane: string; verdict: "APPROVE" | "defects" | "unavailable"; reason?: string };
  batch?: { leader: string; runId: string; prUrl?: string };
  /** Only the leader carries the individual plans for the build and any PR repairs. */
  members?: (Pick<Unit, "key" | "triage"> & Partial<Pick<Unit, "attempts" | "attemptsAtTriage">>)[];
  /** A PR can predate its first Fleet run. Keep its reservation independent of repair history. */
  dependencyPr?: DependencyPr;
  requestedReviews?: (RequestedReview & { at: number })[];
  prFindings?: FindingAnswer[];
  prQueue?: PrQueue;
  /** The PR's queue entries Fleet requested in the last day, and every one on the PR's latest queued head. */
  prEntries?: QueueEntry[];
  prQueueHold?: QueueHold;
  /** Required checks whose failed jobs Fleet reran on this head, and the Actions runs it reran. */
  prRerun?: { prUrl: string; head: string; checks: string[]; runs?: string[] };
  /** Required CI passed on this PR at `head` once the first `attempts` attempts had run. */
  prCiPassed?: { prUrl: string; head: string; attempts: number };
  /** When a pass first read the PR at `head`. */
  prHeadSeen?: { prUrl: string; head: string; at: number };
  /** `holdKey` names the hold being counted. Evidence such as a base commit or run link can change in `holdReason`. */
  prStall?: { head: string; passes: number; holds?: number; holdKey?: string; holdReason?: string; escalation?: string; waiting?: true };
  /** The PR hold that outlasted the repo's stall limit: held on `head` since `since`, stalled from `at`. `key` is the
   * reason without the times, commit IDs and counters that change while the same hold stands. */
  prStalled?: PrHold & { at: number };
  /** The hold keys whose stall was already posted on `head`. */
  prStallsPosted?: { head: string; keys: string[] };
  /** Attempts before the latest triage or retry, even when events share a timestamp. */
  attemptsAtTriage?: number;
  /** Any attempt for the linked PR had partial coverage, even on another issue. */
  partialChecks?: true;
  parked?: Park[];
  refusals?: Record<string, Refusal>;
  answers?: Record<string, Answer>;
  /** Advice cannot authorize a proof choice, a resume or a permit. */
  advice?: Record<string, { question: string; decision: string; at: number }>;
  /** A repeated failure must not spend the same retry decision twice. */
  continuations?: Record<string, string>;
  advisorRetryUsed?: true;
  failBeforeWaiver?: Answer;
  deploy?: Deployment & { id: string; at: number };
  /** Keep the original question across note changes, retries and restarts, including pre-upgrade parks. */
  deployPrompt?: { ref: string; reason: string };
  deployHolds?: number;
  withdrawn?: Withdrawn[];
  walk?: { slotId: string; record: Walk; at: number };
  /** Walk command runs that failed for the current deployment. */
  walkFailures?: number;
  /**
   * The walker found the linked PR's fix cannot be shown by a read-only walk. `accepted` holds the principal's words
   * letting the PR's committed fail-before test stand as the proof instead, and with `deploy` as the deployment too.
   */
  notVisible?: { pr: string; reason: string; at: number; accepted?: { quote: string; source: string; at: number; deploy?: true } };
  note?: Note;
  mac?: MacClaim;
};

type Hold =
  | { type: "refuse"; fingerprint: string; action: string; target?: string; repo?: string; reason: string; held?: PushHeld }
  | { type: "permit"; fingerprint: string; quote: string; source: string }
  | { type: "ask"; ref: string; reason: string; policy?: "close"; release?: ReleaseScope; walk?: true }
  | { type: "resume"; ref: string; quote: string; source: string; choice?: string };

/** A queued walk the walker released because its linked PR's fix cannot be shown read-only. */
export const notVisibleWalk = (u: Unit) => u.state === "walk-queued" && !!u.notVisible && u.notVisible.pr === u.triage.verifyPr;

/** An adopted PR that is its own unit, with no issue behind it. */
export const keyedByPr = (unit: Unit) => !!unit.dependencyPr &&
  unit.dependencyPr.prUrl.toLowerCase() === `https://github.com/${unit.key.replace("#", "/pull/")}`.toLowerCase();

/** A failed repair or delta still identifies its PR even though it never published a result. */
export function currentPrUrl(unit: Unit) {
  const last = unit.attempts.at(-1);
  return unit.dependencyPr?.prUrl ?? last?.prUrl ?? last?.prRepair?.prUrl ?? last?.prDelta?.prUrl;
}

/** An omitted answer stays open for a person, even on the commit this repair just published. */
export function repairedOn(unit: Unit, prUrl: string, head: string) {
  const threads = new Set<string>(), checks = new Set<string>();
  for (const a of unit.attempts) {
    const r = a.prRepair;
    if (a.reason || a.question || r?.prUrl !== prUrl) continue;
    if (r.head === head || a.prHead === head) for (const id of r.threadIds) threads.add(id);
    if (r.head === head) for (const name of r.checks) checks.add(name);
  }
  return { threads, checks };
}

/**
 * A delta blocks another placement unless all prior tries were transient and fewer than three ran. One from before the
 * block still open on this PR says nothing about that block, so it is left out.
 */
export function blockingDelta(unit: Unit, prUrl: string, head: string) {
  const from = openBlock(unit, prUrl, head)?.at ?? 0;
  const tries = unit.attempts.slice(from).filter(a => a.prDelta?.prUrl === prUrl && a.prDelta.head === head &&
    a.outcome !== "parked" && a.outcome !== "failed");
  if (tries.length < 3 && tries.every(a => a.reason?.startsWith("retry:"))) return undefined;
  return tries.at(-1);
}

/**
 * The delta review still blocking this PR at `head`. A new head does not clear a block; a later completed approval does,
 * but only for the code it read. So a branch put back on a blocked head is blocked again, and stays so through any
 * repair that starts there until a review approves the result.
 */
export function openBlock(unit: Unit, prUrl: string, head?: string) {
  const verdicts = unit.attempts.filter(a => a.prDelta?.prUrl === prUrl && (a.blocked !== undefined || (a.outcome === "pr-open" && !a.reason)));
  const last = verdicts.at(-1), on = (oid?: string) => verdicts.findLast(a => a.prDelta!.head === oid);
  const repairs = last ? unit.attempts.slice(unit.attempts.indexOf(last)).filter(a => a.prRepair?.prUrl === prUrl) : [];
  const block = [last, on(head), ...repairs.map(a => on(a.prRepair!.head))].find(a => a?.blocked !== undefined);
  return block && { ...block.prDelta!, runId: block.runId, findings: block.blocked!, at: unit.attempts.indexOf(block) };
}

export const publishedRepair = (a: Attempt, prUrl: string) => !a.reason && !a.question && a.prRepair?.prUrl === prUrl &&
  a.prHead !== undefined && a.prHead !== a.prRepair.head;

/** Heads Fleet published to repair required CI on this PR's head since required CI last passed there. A repair of merge queue checks alone is not one. */
export function ciRepairHeads(unit: Unit, prUrl: string) {
  const since = unit.prCiPassed?.prUrl === prUrl ? unit.prCiPassed.attempts : 0;
  return unit.attempts.slice(since).filter(a => publishedRepair(a, prUrl) &&
    a.prRepair!.checks.some(name => !a.prRepair!.queueChecks?.includes(name))).length;
}

/** The hold a pass of an open PR ended on, at `head` since `since`. */
export type PrHold = { prUrl: string; head: string; key: string; reason: string; since: number };
/** Each open PR's current hold in a repo, kept beside the ledger so a waiting pass leaves the ledger alone. */
export const prHoldsPath = (repo: string, path = ledgerFile()) => join(dirname(path), `pr-holds-${repo.toLowerCase().replace(/[^a-z0-9._-]/g, "-")}.json`);

export function readHolds(path: string): Map<string, PrHold> {
  try { return new Map(Object.entries(JSON.parse(readFileSync(path, "utf8")) as Record<string, PrHold>)); }
  catch { return new Map(); }
}

export function writeHolds(path: string, holds: Map<string, PrHold>) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(Object.fromEntries(holds), null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

/** An open PR whose current hold outlasted the repo's stall limit on its current head. */
export const stalledPr = (unit: Unit) => unit.state === "pr-open" && unit.prStalled !== undefined;

export const DEFAULT_STALLED_PASSES = 3;
export function prPlacementHeld(unit: Unit, cap = DEFAULT_STALLED_PASSES) {
  const stall = unit.prStall;
  return !!stall && (stall.passes >= cap || !!stall.escalation || !!stall.waiting);
}

/** Heads Fleet published to repair merge queue failures on this PR. Required CI passing on the PR head does not reset the count. */
export function queueRepairHeads(unit: Unit, prUrl: string) {
  return unit.attempts.filter(a => publishedRepair(a, prUrl) && !!a.prRepair!.queueChecks?.length).length;
}

/** A comment and a GitHub reviewer request for the same head share one round. */
export function countReviewCycles(unit: Unit, prUrl: string, includeStopped = false) {
  const repairs = unit.attempts.filter(a => (includeStopped || (!a.reason && !a.question)) && a.prRepair?.prUrl === prUrl && (a.prRepair.threadIds.length || a.prRepair.block)).length;
  const heads = new Set(unit.requestedReviews?.filter(r => r.prUrl === prUrl).map(r => r.head));
  return repairs + heads.size;
}

type Change =
  | Hold
  | { type: "advice"; ref: string; question: string; decision: string }
  | { type: "continue"; ref: string; reason: string; choice: "retry" | "skip" | "wait" }
  | { type: "waive-fail-before"; quote: string; source: "issue-comment" | "transcript" }
  | { type: "adopt"; pr: DependencyPr; held?: string }
  | { type: "mac-claim"; kind: MacKind; files: string[]; lease: string; by: string; leaseMs: number; ref?: string }
  | { type: "mac-release"; lease: string; reason: string; lapsed?: true }
  | { type: "mac-finish"; lease: string; pr: DependencyPr; held?: string }
  | { type: "request-review"; request: RequestedReview }
  | { type: "pr-finding"; answer: FindingAnswer }
  | ({ type: "pr-queue" } & PrQueue)
  | ({ type: "pr-enqueue" } & QueueEntry)
  | { type: "queue-hold"; prUrl: string; head: string; hold: QueueHold }
  | { type: "queue-release"; prUrl: string; head: string; why: string; reset?: string[] }
  | { type: "pr-rerun"; prUrl: string; head: string; checks: string[]; runId?: string }
  | { type: "pr-ci-passed"; prUrl: string; head: string }
  | { type: "pr-head-seen"; prUrl: string; head: string; seenAt: number }
  | { type: "babysit"; prUrl: string; head: string; limit: number; reason?: string; hold?: boolean; holdKey?: string; monitorRef?: string }
  | { type: "pr-stalled"; hold?: PrHold }
  | ({ type: "triage" } & Triage)
  | { type: "retriage-failed"; error: string }
  | { type: "priority"; rank: number }
  | { type: "deploy"; sha: string; deploy: Deployment; id: string }
  | { type: "deploy-walk"; tool: string; id: string }
  | { type: "deploy-withdraw"; why: string }
  | { type: "walk-violation"; id: string; slotId: string }
  | { type: "walk-failed"; id: string; reason: string }
  | { type: "walk-not-visible"; id: string; slotId: string; reason: string }
  | { type: "accept-test"; quote: string; source: "issue-comment" | "transcript"; deploy?: true }
  | { type: "walk"; id: string; slotId: string; record: Walk }
  | { type: "confirm-link"; verifyPr: string; files: string[]; plan?: VerifyPlan }
  | ({ type: "dispatch"; clearOf?: string[] } & Dispatch)
  | { type: "heartbeat" | "reclaim"; runId: string; blocked?: string }
  | { type: "quality"; runId: string; previous?: string; next: QualityChange }
  | { type: "abandon"; runId: string; reason: string }
  | { type: "finish"; runId: string; outcome: Outcome; verifyFormat?: "digest" | "fail-before" | "assertions" }
  | { type: "escalate"; reason: string; advisorEligible?: true }
  | { type: "retry"; reason: string; limit?: number }
  | ({ type: "reconcile"; to: Reconciled } & Reconciliation)
  | ({ type: "look-start"; prUrl: string } & LookRun)
  | { type: "look-result"; runId: string; result: LookResult }
  | { type: "look-published"; runId: string }
  | { type: "look-unfiled"; runId: string; findings: string[] };
type Event = Change & { key: string; at: number };
type Units = Map<string, Unit>;
const MAX_OUTPUT_BYTES = 4096;
export const DAY_MS = 24 * 60 * 60_000;
/** A second look whose run fails is placed again on later passes until it has failed this many times. */
export const LOOK_TRIES = 3;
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

function validRelease(release: ReleaseScope) {
  return typeof release.change === "string" && !!release.change.trim() && Array.isArray(release.files) &&
    release.files.length > 0 && release.files.every(file => typeof file === "string" && !!file.trim());
}

const fileList = (v: unknown) => Array.isArray(v) && v.length <= 100 && v.every(f => typeof f === "string" && f.length > 0 && f.length <= 300);

function checkHeadReruns(reruns: HeadRerun[] | undefined) {
  if (reruns === undefined) return;
  if (!Array.isArray(reruns) || !reruns.length || reruns.length > 10) throw new Error("Invalid head reruns");
  for (const r of reruns) {
    if (typeof r !== "object" || r === null) throw new Error("Invalid head rerun");
    required(r.command, "command");
    const ok = "skipped" in r ? typeof r.skipped === "string" && r.skipped.length > 0 && Buffer.byteLength(r.skipped) <= MAX_OUTPUT_BYTES
      : fileList(r.files) && r.files.length > 0 && fileList(r.failing) && typeof r.outcome === "string" && Number.isFinite(r.ms) && r.ms >= 0;
    if (!ok) throw new Error("Invalid head rerun");
  }
}

/** A check's output tail cut to its last MAX_OUTPUT_BYTES, starting on a whole character. */
function cappedTail(evidence: Evidence): Evidence {
  const bytes = Buffer.from(evidence.output, "utf8");
  if (bytes.length <= MAX_OUTPUT_BYTES) return evidence;
  let start = bytes.length - MAX_OUTPUT_BYTES;
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return { command: evidence.command, output: bytes.subarray(start).toString("utf8") };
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

/** A deploy question gives way to a deployment walk under a fresh plan only while the unit's proof still proves that plan. */
export function keepsProofForWalk(unit: Unit, plan: VerifyPlan): boolean {
  const close = plan.close, stored = unit.triage.evidence?.verifyPlan?.close;
  if (unit.state !== "held" || !unit.deployPrompt || !close || !stored || close.fix !== stored.fix || close.need !== stored.need) return false;
  if (close.need === "hosted-walk") return true;
  const proof = unit.attempts.at(-1)?.verification;
  return proof?.status === "pass" && proof.sha === plan.sha && proves(unit.triage.evidence!.files, proof.checks, plan);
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

/** A PR can be awaiting attention with only historical attempts, none holding a live lease. */
function currentAttempt(unit: Unit) {
  return unit.attempts.length === unit.attemptsAtTriage ? undefined : unit.attempts.at(-1);
}

function repoOf(key: string) {
  return key.split("#")[0].toLowerCase();
}

/** A dispatched run that parked on the principal and outlived its lease has stopped: it is due for recovery and reserves nothing. */
function parkedAndExpired(unit: Unit, at: number) {
  return unit.state === "dispatched" && Boolean(unit.parked?.length) && unit.attempts.at(-1)!.leaseUntil <= at;
}

/** `clearOf`: open PRs a content check found to merge cleanly with this change, so their shared files do not conflict. */
function overlapping(units: Units, key: string, files: string[], at: number, stackOn?: string, clearOf: string[] = []) {
  const repo = repoOf(key);
  const paths = new Set(files);
  return [...units.values()].filter(unit => {
    if (macClaimed(unit, at) && repoOf(unit.key) === repo) return unit.mac!.files.some(file => !paths.size || paths.has(file));
    if (!inFlight(unit) || unit.triage.verdict === "verify" || repoOf(unit.key) !== repo || parkedAndExpired(unit, at)) return false;
    const reservation = unit.dependencyPr ?? unit.attempts.at(-1)!;
    if (stackOn !== undefined && unit.state === "pr-open" && currentPrUrl(unit) === stackOn) return false;
    if (unit.state === "pr-open" && clearOf.includes(currentPrUrl(unit) ?? "")) return false;
    const reserved = reservation.files;
    return !paths.size || !reserved.length || reserved.some(file => paths.has(file));
  });
}

function unpark(unit: Unit, ref: string) {
  const rest = (unit.parked ?? []).filter(p => p.ref !== ref);
  if (rest.length) unit.parked = rest;
  else delete unit.parked;
}

function withdrawQuestion(unit: Unit, asked: Park, why: string, at: number) {
  unpark(unit, asked.ref);
  unit.withdrawn = [...unit.withdrawn ?? [], { ref: asked.ref, question: asked.reason, why, at, ...(asked.release && { release: asked.release }) }];
}

const UNTARGETED_WALK = "No deployment target maps to the merged change. A principal-machine walk on a production host confirms the deployment instead.";

/** Close the deploy question rather than leave it waiting on the principal. Its answers stay. */
function withdrawDeployPrompt(unit: Unit, why: string, at: number) {
  const asked = unit.parked?.find(p => p.ref === unit.deployPrompt?.ref);
  if (asked) withdrawQuestion(unit, asked, why, at);
  delete unit.deployPrompt;
}

const walkAsk = (key: string) => ["Fleet could not run the ",
  ` walk for ${key}. Reply once it can run again and Fleet retries the walk once. If it still cannot run, closure is left to you.`] as const;
export const walkQuestion = (key: string, tool: string) => walkAsk(key).join(tool);

/** Walk questions recorded without the flag are recognised by their wording, whatever the tool was called. */
function unflaggedWalkQuestion(key: string, reason: string) {
  const [before, after] = walkAsk(key);
  return reason.startsWith(before) && reason.endsWith(after) && reason.length > before.length + after.length;
}

/** A policy ask names a particular run and main commit. It cannot authorize or hold a later verification. */
function retireCloseAsk(unit: Unit) {
  for (const park of unit.parked ?? []) if (park.policy === "close") unpark(unit, park.ref);
}

/** Reclassify plans made before the assertion and browser eligibility checks, or before lanes replaced `hostedLane`. */
export function legacyClose(unit: Unit) {
  const close = unit.triage.evidence?.verifyPlan?.close;
  return !!close && (close.proofVersion !== PROOF_VERSION || close.hostedLane !== undefined);
}

function hold(unit: Unit, event: Hold & { at: number }, historical: boolean, replay: boolean): Unit {
  const { at } = event;
  unit.changedAt = at;
  const park = (kind: Park["kind"], ref: string, reason: string) => {
    required(ref, "ref");
    required(reason, "reason");
    const walk = event.type === "ask" && !event.policy && (event.walk === true || (replay && unflaggedWalkQuestion(unit.key, reason)));
    unit.parked = [...(unit.parked ?? []).filter(p => p.ref !== ref), { kind, ref, reason, at, ...(event.type === "ask" && event.policy && { policy: event.policy }),
      ...(event.type === "ask" && event.release && { release: event.release }), ...(walk && { walk: true as const }) }];
  };
  if (event.type === "refuse") {
    required(event.action, "action");
    if (event.action === "close") retireCloseAsk(unit);
    park("refusal", event.fingerprint, event.reason);
    unit.refusals = { ...unit.refusals, [event.fingerprint]: { action: event.action, ...(event.target && { target: event.target }), ...(event.repo && { repo: event.repo }), reason: event.reason, at,
      ...(event.held && { held: event.held }) } };
  } else if (event.type === "permit") {
    const refusal = unit.refusals?.[event.fingerprint];
    if (!refusal) throw new Error(`${unit.key} has no refusal ${event.fingerprint}`);
    required(event.quote, "quote");
    required(event.source, "source");
    refusal.permit = { at, quote: event.quote, source: event.source };
    unpark(unit, event.fingerprint);
  } else if (event.type === "ask") {
    if (event.policy && (unit.state !== "verified" || (!historical && unit.triage.evidence?.verifyPlan?.close && !readyToClose(unit)))) throw new Error("Close requires a verified unit");
    if (event.release && (event.policy || !validRelease(event.release))) throw new Error("Invalid release question");
    park("question", event.ref, event.reason);
    if (unit.state === "escalated" && unit.note && !unit.note.needsOwner) unit.note.question = event.reason;
    // Bound even without a hold count, so a plan with nothing to deploy can still withdraw it.
    if (event.reason.startsWith(deploymentSubject(unit)))
      unit.deployPrompt = { ref: event.ref, reason: event.reason };
  } else {
    const asked = unit.parked?.find(p => p.kind === "question" && p.ref === event.ref);
    // Older ledgers could accept a release answer after a triage that now withdraws the question.
    const release = !asked && replay && !unit.answers?.[event.ref]
      ? unit.withdrawn?.findLast(q => q.ref === event.ref)?.release : asked?.release;
    if (!asked && !release) throw new Error(`${unit.key} is not waiting on ${event.ref}`);
    required(event.quote, "quote");
    required(event.source, "source");
    unit.answers = { ...unit.answers, [event.ref]: { quote: event.quote, source: event.source, at, ...(event.choice && { choice: event.choice }), ...(release && { release }),
      ...(asked?.walk && { walk: true as const }) } };
    delete unit.advisorRetryUsed;
    if (unit.note) delete unit.note.needsOwner;
    if (unit.deployHolds && event.ref === unit.deployPrompt?.ref) {
      if (/^(?:retry|try again(?: now)?|check the original build again)[.!]?$/i.test((event.choice ?? event.quote).trim())) unit.deployHolds = 0;
      else {
        delete unit.deployHolds;
        unit.state = "escalated";
        unit.note = { reason: "Owner answered without requesting a deployment retry. Close manually.", needsOwner: true };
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

// Only the leader owns a lease. Replay the membership changes in the same event as the run transition.
function apply(units: Units, event: Event, replay = false): Unit {
  const previous = units.get(event.key);
  const unit = applyChange(units, event, replay);
  if (event.type === "retry" || (event.type === "continue" && event.choice === "retry")) unit.lastRetryAt = event.at;
  if (!previous?.members || !previous.batch || previous.batch.prUrl) return unit;
  // A push claim keeps its batch, so a release resumes the same build.
  if (unit.state === "held" && unit.mac?.kind === "push" && !unit.mac.ended) return unit;
  // A PR handed back from the principal's machine does not carry the batch: its members start over.
  if (unit.state === "pr-open" && event.type !== "mac-finish") {
    previous.batch.prUrl = currentPrUrl(unit);
  } else if (unit.state !== "dispatched" && unit.state !== "parked" && unit.state !== "escalated") {
    for (const { key } of previous.members) {
      const member = units.get(key)!;
      if (member.state !== "batched") continue;
      // Collection runs after polling. A cancelled batch must see a fresh poll before any member can start again.
      member.state = event.type === "reconcile" ? "held" : event.type === "finish" && terminal(unit.state) ? unit.state : "triaged";
      member.changedAt = event.at;
      if (!terminal(member.state)) delete member.batch;
    }
    if (!terminal(unit.state)) {
      delete unit.batch;
      delete unit.members;
    }
  }
  return unit;
}

export function builderLanes(unit: Unit, prUrl: string) {
  return new Set(unit.attempts.filter(a => a.prUrl === prUrl && !a.prDelta &&
    (!a.prRepair || (a.prHead && a.prHead !== a.prRepair.head))).flatMap(a => [a.route?.lane, ...a.builtBy ?? []]));
}

export function independentReviewer(builders: ReadonlySet<string | undefined>, lane: string): boolean {
  if (!SECOND_LOOK_LANES.some(name => name === lane)) return false;
  const reviewerId = laneIdentity(lane);
  const reviewerLab = laneLab(lane);
  if (!reviewerId || !reviewerLab || VENDOR_IDS.some(id => id === reviewerLab)) return false;
  for (const builder of builders) {
    if (!builder) return false;
    const builderId = laneIdentity(builder);
    if (!builderId || builderId === reviewerId) return false;
  }
  return true;
}

const CLAIMED = "Claimed for the principal's machine. Nothing was permitted.";

function claimForMac(unit: Unit, event: Extract<Event, { type: "mac-claim" }>): Unit {
  const { at, kind, ref } = event;
  if (macClaimed(unit, at)) throw new Error(`${unit.key} is claimed by ${unit.mac!.by} until ${new Date(unit.mac!.until).toISOString()}`);
  required(event.lease, "lease");
  required(event.by, "claimant");
  const until = leaseEnd(at, event.leaseMs);
  let push: PushHeld | undefined;
  // A lapsed claim that nothing has put back yet hands what it took to this one.
  const carried = unit.mac && !unit.mac.ended ? unit.mac : undefined;
  let asked = carried?.asked ?? [];
  let note = carried?.note;
  const take = (park: Park) => {
    asked = [...asked.filter(p => p.ref !== park.ref), park];
    withdrawQuestion(unit, park, CLAIMED, at);
  };
  if (kind === "triage") {
    if (unit.state !== "blocked" || !unit.triage.release) throw new Error(`${unit.key} holds no off-limits triage block`);
    for (const park of unit.parked ?? []) if (park.release) take(park);
  } else if (kind === "push") {
    const attempt = unit.attempts.at(-1);
    const held = ref === undefined ? undefined : unit.refusals?.[ref];
    if (unit.state === "dispatched" && attempt && held?.held && !held.permit && held.held.runId === attempt.runId) {
      push = held.held;
      attempt.outcome = "abandoned";
      attempt.finishedAt = at;
      attempt.reason = CLAIMED;
      unit.state = "held";
      note = unit.note;
      unit.note = { reason: "The refused push is claimed for the principal's machine", ...(attempt.prRepair && { prUrl: attempt.prRepair.prUrl }) };
      const park = unit.parked?.find(p => p.ref === ref);
      if (park) take(park);
    } else if (macPush(unit)) push = unit.mac!.push;
    else throw new Error(`${unit.key} holds no refused push`);
  } else if (kind !== "label" || unit.state !== "held") throw new Error(`${unit.key} is not held by a label`);
  unit.mac = { kind, files: normalizeFiles(event.files), lease: event.lease, by: event.by, at, until, ...(push && { push }),
    ...(asked.length && { asked }), ...(note && { note }) };
  unit.changedAt = at;
  return unit;
}

/** Puts back what a claim took when it ends without a PR, so an answer does what it would have done without the claim. */
function returnToFleet(unit: Unit, why: string, at: number) {
  const { kind, push, note } = unit.mac!;
  let asked = unit.mac!.asked ?? [];
  if (kind === "push") {
    const attempt = unit.attempts.at(-1);
    if (unit.state !== "held" || !attempt || attempt.runId !== push?.runId || attempt.outcome !== "abandoned" || attempt.reason !== CLAIMED) return;
    delete attempt.outcome;
    delete attempt.finishedAt;
    delete attempt.reason;
    attempt.leaseUntil = leaseEnd(at, attempt.leaseMs);
    unit.state = "dispatched";
    if (note) unit.note = note;
    else delete unit.note;
  } else if (kind === "triage") {
    if (unit.state !== "blocked") return;
    asked = asked.filter(p => p.release?.change === unit.triage.release?.change);
  }
  for (const park of asked) {
    unit.parked = [...(unit.parked ?? []).filter(p => p.ref !== park.ref), { ...park, returned: why }];
    unit.withdrawn = unit.withdrawn?.filter(w => w.ref !== park.ref || w.why !== CLAIMED);
  }
}

function applyChange(units: Units, event: Event, replay: boolean): Unit {
  const { key, at } = event;
  if (typeof key !== "string" || !/^[\w-]+\/[\w.-]+#[1-9]\d*$/.test(key)) throw new Error("Invalid issue key");
  if (!Number.isSafeInteger(at)) throw new Error("Invalid event time");
  const unit = units.get(key);
  // Reviews have their own reservation and never reopen a unit or take its file leases.
  if (event.type === "look-start" || event.type === "look-result" || event.type === "look-published" || event.type === "look-unfiled") {
    const job = unit?.secondLookJob;
    if (!unit || !job) throw new Error("No second look queued");
    if (event.type === "look-start") {
      const builders = builderLanes(unit, job.prUrl);
      const eligible = replay ? !builders.has(event.lane) : independentReviewer(builders, event.lane);
      if (unit.secondLook || job.prUrl !== event.prUrl || job.run || (job.sha && job.sha !== event.sha) ||
          !/^[a-f0-9]{40}$/.test(event.sha) || !/^[\w-]+$/.test(event.runId) || !/^[\w-]+$/.test(event.lane) ||
          !eligible) throw new Error("Invalid second look reservation");
      job.sha = event.sha;
      job.run = { runId: event.runId, lane: event.lane, at };
      return unit;
    }
    if (!job.run || job.run.runId !== event.runId) throw new Error("Second look run changed");
    if (event.type === "look-published" || event.type === "look-unfiled") {
      if (!job.findings) throw new Error("No pending second look findings");
      if (event.type === "look-unfiled") job.unfiled = event.findings;
      delete job.findings;
      return unit;
    }
    if (unit.secondLook) throw new Error("Second look already completed");
    const { verdict } = event.result;
    const { lane } = job.run;
    if (verdict === "failed") job.failures++;
    if (verdict === "busy" || (verdict === "failed" && job.failures < LOOK_TRIES)) {
      delete job.run;
      return unit;
    }
    if (verdict === "defects") job.findings = event.result.findings;
    const reason = event.result.verdict === "failed" ? event.result.reason : undefined;
    unit.secondLook = { at, lane, verdict: verdict === "failed" ? "unavailable" : verdict, ...(reason && { reason }) };
    return unit;
  }
  if (unit && terminal(unit.state)) throw new Error(`${key} is terminal`);
  if (unit && macClaimed(unit, at) && (["triage", "dispatch", "retry", "continue", "escalate", "adopt"].includes(event.type) || (event.type === "ask" && event.release)))
    throw new Error(`${key} is claimed for the principal's machine by ${unit.mac!.by} until ${new Date(unit.mac!.until).toISOString()}; fleet orchestrate mac-finish ends the claim`);

  if (event.type === "adopt") {
    const { prUrl, head, branch, files, principal } = event.pr;
    const [repo, number] = key.split("#");
    const pr = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)$/i.exec(prUrl);
    if (!pr || pr[1]!.toLowerCase() !== repo!.toLowerCase() || (!principal && pr[2] !== number) || !/^[a-f0-9]{40}$/.test(head))
      throw new Error("Invalid adopted PR URL or head");
    required(branch, "PR branch");
    if (event.held !== undefined) required(event.held, "hold reason");
    const adopted = unit?.dependencyPr;
    // The principal can hand over an issue whose own work has not started. Anything in flight or tending a PR keeps it.
    if (unit && (adopted ? adopted.prUrl.toLowerCase() !== prUrl.toLowerCase() || !adopted.principal !== !principal ||
        (unit.state !== "held" && unit.state !== "pr-open")
      : !principal || !["triaged", "blocked", "held", "escalated"].includes(unit.state) || unit.triage.verdict === "verify" || unit.note?.prUrl))
      throw new Error(`${key} cannot be adopted while ${unit.state}`);
    const next: Unit = {
      ...unit, key, state: event.held ? "held" : "pr-open", changedAt: at, attempts: unit?.attempts ?? [],
      triage: (adopted || unit?.triage.verdict === "take") ? unit!.triage
        : { verdict: "take", at, reason: principal ? `Adopted ${prUrl} on the principal's word` : "Adopted dependency update" },
      ...(unit && !adopted && { attemptsAtTriage: unit.attempts.length }),
      dependencyPr: { prUrl, head, branch, files: normalizeFiles(files), ...(principal && { principal: true as const }), ...(adopted?.mac && { mac: true as const }) },
    };
    delete next.note;
    if (event.held) next.note = { reason: event.held, prUrl };
    units.set(key, next);
    return next;
  }

  if (event.type === "triage") {
    if (unit && keyedByPr(unit)) throw new Error("An adopted PR is not an issue");
    if (unit?.state === "batched") throw new Error(`${key} belongs to ${unit.batch!.leader}`);
    const { verdict, reason, attempt, evidence, fixedBy, verifyPr, parts, opened, rank, override, code } = event;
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
    if (code !== undefined && typeof code !== "string") throw new Error("Invalid triage code");
    if (override !== undefined) {
      required(override.reason, "override reason");
      if (!verdicts.includes(override.judged)) throw new Error("Invalid judged verdict");
    }
    if (unit && inFlight(unit)) throw new Error(`${key} is in flight`);
    const { release } = event;
    if (release && (verdict !== "blocked" || !validRelease(release))) throw new Error("Invalid triage release");
    if (unit) {
      retireCloseAsk(unit);
      for (const asked of unit.parked ?? []) {
        if (!asked.release) continue;
        if (release?.change === asked.release.change && asked.release.files.some(file => release.files.includes(file))) continue;
        withdrawQuestion(unit, asked, "The newer triage no longer touches those off-limits paths for this change.", at);
      }
    }
    const close = evidence?.verifyPlan?.close;
    if (unit?.deployPrompt && close?.noDeploy) withdrawDeployPrompt(unit, "The merged change touches no deployed app, so there is no deployment to confirm.", at);
    if (unit?.deployPrompt && noDeployTarget(close)) withdrawDeployPrompt(unit, "No deployment target maps to the merged change, so there is no deployment to confirm. Close manually.", at);
    if (unit?.deployPrompt && close?.untargeted) withdrawDeployPrompt(unit, UNTARGETED_WALK, at);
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
        ...((close.deploy || close.need === "hosted-walk") && close.need !== "manual" && !noDeployTarget(close) && { deployHolds: 1 + (verifyPr === unit?.triage.verifyPr ? unit?.deployHolds ?? 0 : 0) }) }),
      triage: { verdict, at, reason, attempt, evidence, fixedBy, verifyPr, parts, opened, rank, override, ...(code !== undefined && { code }),
        ...(release && { release }),
        ...(verdict === "take" && event.batchable === true && { batchable: true }),
        ...((verdict === "take" || verdict === "verify") && typeof event.change === "string" && { change: event.change }) },
      ...(unit?.batch?.prUrl && (unit.batch.prUrl === verifyPr || (verdict === "blocked" && unit.note?.prUrl === unit.batch.prUrl)) && { batch: unit.batch }),
      attempts: unit?.attempts ?? [],
      ...(unit?.requestedReviews && { requestedReviews: unit.requestedReviews }),
      ...(unit?.lastRetryAt !== undefined && { lastRetryAt: unit.lastRetryAt }),
      ...(unit?.prHeadSeen && { prHeadSeen: unit.prHeadSeen }),
      ...(unit?.prFindings && { prFindings: unit.prFindings }),
      ...(unit?.prEntries && { prEntries: unit.prEntries }),
      ...(unit?.prQueueHold && { prQueueHold: unit.prQueueHold }),
      ...(unit?.secondLookJob && { secondLookJob: unit.secondLookJob }),
      ...(unit?.secondLook && { secondLook: unit.secondLook }),
      attemptsAtTriage: unit?.attempts.length ?? 0,
      // A fresh verdict is about the code; what the principal refused, asked or answered still stands.
      ...(unit?.parked && { parked: unit.parked }),
      ...(unit?.refusals && { refusals: unit.refusals }),
      ...(unit?.answers && { answers: unit.answers }),
      ...(unit?.withdrawn && { withdrawn: unit.withdrawn }),
      ...(unit?.advice && { advice: unit.advice }),
      ...(unit?.continuations && { continuations: unit.continuations }),
      ...(unit?.advisorRetryUsed && { advisorRetryUsed: true as const }),
      ...(unit?.failBeforeWaiver && { failBeforeWaiver: unit.failBeforeWaiver }),
      ...(unit?.notVisible && { notVisible: unit.notVisible }),
      ...(unit?.mac && { mac: unit.mac }),
    };
    // A fresh verdict cannot lift an escalation that waits for the owner.
    if (unit?.note?.needsOwner) {
      next.state = "escalated";
      next.note = { reason: unit.note.reason, needsOwner: true };
      delete next.deployHolds;
    }
    units.set(key, next);
    return next;
  }

  if (!unit) throw new Error(`No triage for ${key}`);
  if (event.type === "retriage-failed") {
    if (unit.state !== "blocked" || unit.triage.verdict !== "blocked") throw new Error("Re-triage requires a blocked verdict");
    required(event.error, "re-triage error");
    unit.retriageFailure = { at, error: event.error, count: (unit.retriageFailure?.count ?? 0) + 1 };
    return unit;
  }
  if (event.type === "advice") {
    const { ref, question, decision } = event;
    required(ref, "ref");
    required(question, "question");
    required(decision, "decision");
    unit.advice = { ...unit.advice, [ref]: { question, decision, at } };
    unit.changedAt = at;
    return unit;
  }
  if (event.type === "continue") {
    const { ref, choice, reason } = event;
    required(ref, "ref");
    required(reason, "reason");
    if (!unit.advice?.[ref] && !unit.answers?.[ref]) throw new Error("Missing escalation decision");
    if (unit.parked?.length || unit.note?.needsOwner) throw new Error("Waiting for the principal");
    if (choice === "wait") {
      if (unit.state !== "pr-open" || unit.prStall?.escalation !== reason) throw new Error("PR hold changed");
      delete unit.prStall.escalation;
      unit.prStall.waiting = true;
      unit.changedAt = at;
      return unit;
    }
    if (unit.state !== "escalated" || unit.note?.reason !== reason) throw new Error("Escalation changed");
    if (unit.continuations?.[ref]) throw new Error("Escalation decision already used");
    unit.continuations = { ...unit.continuations, [ref]: reason };
    if (choice === "skip") {
      if (unit.dependencyPr || currentAttempt(unit)?.prRepair) throw new Error("Cannot skip an open PR");
      unit.state = "skipped";
      unit.changedAt = at;
      return unit;
    }
    if (choice !== "retry") throw new Error("Invalid escalation decision");
    if (!unit.answers?.[ref]) {
      if (!replay && unit.advisorRetryUsed) throw new Error("Advisor retry already used");
      unit.advisorRetryUsed = true;
    }
  }
  if (event.type === "priority") {
    if (unit.state !== "triaged" || unit.triage.verdict !== "take" || !Number.isSafeInteger(event.rank) || event.rank < 0)
      throw new Error(`Invalid priority for ${key}`);
    unit.triage.rank = event.rank;
    return unit;
  }
  if (event.type === "retry" || event.type === "continue") {
    required(event.reason, "reason");
    // Earlier retries could reset partial counts. Preserve those decisions when replaying their history.
    if (event.type === "retry" && unit.state === "pr-open" &&
        (unit.prStalled || prPlacementHeld(unit, event.limit) || (replay && event.limit === undefined && unit.prStall))) {
      if (unit.parked?.length || unit.note?.needsOwner) throw new Error("Waiting for the principal");
      delete unit.prStall;
      delete unit.prStalled;
      unit.changedAt = at;
      return unit;
    }
    if (inFlight(unit)) throw new Error(`${key} is in flight`);
    if (unit.state !== "escalated" && unit.state !== "parked")
      throw new Error(`${key} is ${unit.state}, expected escalated or parked`);

    // Replay old retries faithfully without letting a new retry bypass a pending question.
    const last = currentAttempt(unit);
    if (!replay && unit.state === "escalated" && unit.parked?.some(p => p.kind === "question"))
      throw new Error("Answer the escalation question before retrying");
    if (last?.question) {
      const question = squash(last.question);
      for (const park of unit.parked ?? [])
        if (park.kind === "question" && !park.policy && park.reason === question) {
          if (!replay) throw new Error("Answer the parked question before retrying");
          unpark(unit, park.ref);
        }
    }
    delete unit.note;
    // Reuse the original plan's dispatch or deployment gates without carrying forward stale proof.
    if (unit.triage.verdict === "verify") return apply(units, { ...unit.triage, type: "triage", key, at }, replay);
    unit.state = unit.dependencyPr || last?.prRepair || last?.prDelta ? "pr-open" : "triaged";
    unit.attemptsAtTriage = unit.attempts.length;
    unit.changedAt = at;
    return unit;
  }
  if (event.type === "waive-fail-before") {
    required(event.quote, "quote");
    if (event.source !== "issue-comment" && event.source !== "transcript") throw new Error("Invalid fail-before waiver source");
    unit.failBeforeWaiver = { quote: event.quote, source: event.source, at };
    unit.changedAt = at;
    return unit;
  }
  if (event.type === "pr-queue" || event.type === "pr-enqueue" || event.type === "queue-hold" || event.type === "queue-release" ||
      event.type === "pr-rerun" || event.type === "pr-ci-passed" || event.type === "pr-head-seen" || event.type === "babysit") {
    const { prUrl, head } = event;
    const queuedRepair = event.type === "pr-queue" && unit.state === "dispatched" && unit.prQueue?.prUrl === prUrl &&
      unit.attempts.at(-1)?.prRepair?.prUrl === prUrl;
    if ((!queuedRepair && unit.state !== "pr-open") || currentPrUrl(unit) !== prUrl || !/^[a-f0-9]{40}$/.test(head))
      throw new Error("Expected the unit's current open PR and a valid head");
    const names = (value: unknown, what: string) => {
      if (!Array.isArray(value) || value.some(name => typeof name !== "string" || !name.trim())) throw new Error(`Invalid ${what}`);
      return value as string[];
    };
    if (event.type === "pr-queue") {
      const { checks } = event;
      if (checks !== undefined && (!Array.isArray(checks) || checks.some(c => typeof c?.name !== "string" || !c.name.trim())))
        throw new Error("Invalid merge queue checks");
      unit.prQueue = { prUrl, head, removedFor: event.removedFor, ...(checks && { checks }), ...(event.conflict && { conflict: true }) };
    } else if (event.type === "pr-enqueue") {
      const { queuedAt, rerun } = event;
      if (!Number.isSafeInteger(queuedAt)) throw new Error("Invalid queue entry time");
      if (rerun !== undefined && !names(rerun, "merge queue reruns").length) throw new Error("Invalid merge queue reruns");
      const kept = (unit.prEntries ?? []).filter(e => e.prUrl === prUrl && (e.head === head || e.queuedAt > queuedAt - DAY_MS));
      unit.prEntries = [...kept, { prUrl, head, queuedAt, ...(rerun && { rerun }) }];
    } else if (event.type === "queue-hold") {
      const { hold } = event;
      if (hold?.prUrl !== prUrl || hold.head !== head || !["base", "check", "day"].includes(hold.kind) || !Number.isSafeInteger(hold.count) || hold.count < 0)
        throw new Error("Invalid merge queue hold");
      names(hold.checks, "merge queue hold checks");
      required(hold.reason, "hold reason");
      unit.prQueueHold = hold;
    } else if (event.type === "queue-release") {
      required(event.why, "release reason");
      const held = unit.prQueueHold?.prUrl === prUrl ? unit.prQueueHold : undefined;
      if (!held) throw new Error(`${unit.key} has no merge queue hold on ${prUrl}`);
      const asked = held.ref ? unit.parked?.find(p => p.kind === "question" && p.ref === held.ref) : undefined;
      if (asked) withdrawQuestion(unit, asked, event.why, at);
      delete unit.prQueueHold;
      // The check passed on the base again, so the head's reruns of it start over.
      const reset = event.reset === undefined ? [] : names(event.reset, "reset checks");
      if (reset.length && unit.prEntries) unit.prEntries = unit.prEntries.map(e => {
        const rerun = e.rerun?.filter(name => !reset.includes(name));
        const { rerun: _, ...entry } = e;
        return rerun?.length ? { ...entry, rerun } : entry;
      });
    } else if (event.type === "pr-rerun") {
      if (!Array.isArray(event.checks) || !event.checks.length) throw new Error("Rerun requires check names");
      event.checks.forEach(name => required(name, "check name"));
      if (event.runId !== undefined && !/^\d+$/.test(event.runId)) throw new Error("Invalid Actions run ID");
      const prior = unit.prRerun?.prUrl === prUrl && unit.prRerun.head === head ? unit.prRerun : undefined;
      const runs = [...new Set([...prior?.runs ?? [], ...event.runId ? [event.runId] : []])];
      unit.prRerun = { prUrl, head, checks: [...new Set([...prior?.checks ?? [], ...event.checks])], ...(runs.length && { runs }) };
    } else if (event.type === "pr-ci-passed") {
      unit.prCiPassed = { prUrl, head, attempts: unit.attempts.length };
    } else if (event.type === "pr-head-seen") {
      if (!Number.isSafeInteger(event.seenAt)) throw new Error("Invalid head seen time");
      if (unit.prHeadSeen?.prUrl !== prUrl || unit.prHeadSeen.head !== head) unit.prHeadSeen = { prUrl, head, at: event.seenAt };
    } else if (!event.reason) {
      const asked = unit.parked?.find(p => p.kind === "question" && p.ref === event.monitorRef);
      if (asked) withdrawQuestion(unit, asked, "The PR stall cleared", at);
      delete unit.prStall;
    } else {
      if (!Number.isSafeInteger(event.limit) || event.limit < 1) throw new Error("Invalid PR stall limit");
      const prior = unit.prStall?.head === head ? unit.prStall : undefined;
      if (prior?.escalation) throw new Error("PR already escalated on this head");
      if (event.hold) {
        const holdKey = event.holdKey ?? event.reason;
        const holds = prior && (prior.holdKey ?? prior.holdReason) === holdKey ? (prior.holds ?? 0) + 1 : 1;
        unit.prStall = { head, passes: prior?.passes ?? 0, holds, ...(event.holdKey && { holdKey }), holdReason: event.reason,
          ...(holds >= event.limit && { escalation: `${prUrl} held for ${holds} passes at ${head.slice(0, 12)}: ${event.reason}` }) };
      } else if (prior && prior.passes >= event.limit) {
        prior.holdReason = event.reason;
        prior.escalation = `${prUrl} stalled for ${prior.passes} passes at ${head.slice(0, 12)}: ${event.reason}`;
      }
    }
    unit.changedAt = at;
    return unit;
  }
  if (event.type === "pr-stalled") {
    if (!event.hold) {
      delete unit.prStalled;
      return unit;
    }
    const { prUrl, head, key: holdKey, reason, since } = event.hold;
    if (unit.state !== "pr-open" || currentPrUrl(unit) !== prUrl || !/^[a-f0-9]{40}$/.test(head))
      throw new Error("Expected the unit's current open PR and a valid head");
    required(holdKey, "hold key");
    required(reason, "reason");
    if (!Number.isSafeInteger(since) || since > at) throw new Error("Invalid hold start");
    unit.prStalled = { prUrl, head, key: holdKey, reason, since, at };
    const posted = unit.prStallsPosted?.head === head ? unit.prStallsPosted.keys : [];
    if (!posted.includes(holdKey)) unit.prStallsPosted = { head, keys: [...posted, holdKey] };
    return unit;
  }
  if (event.type === "request-review") {
    const { prUrl, head, action, round } = event.request;
    if (unit.state !== "pr-open" || currentPrUrl(unit) !== prUrl || !/^[a-f0-9]{40}$/.test(head) ||
        (unit.dependencyPr && unit.dependencyPr.head !== head) || (action !== "comment" && action !== "request-review"))
      throw new Error("Review request requires the unit's current open PR and head");
    const prior = unit.requestedReviews?.filter(r => r.prUrl === prUrl && r.head === head) ?? [];
    if (prior.some(r => r.action === action)) throw new Error(`Already requested review via ${action} for this head`);
    // Older ledgers counted stopped repairs in the round number.
    if (round !== (prior[0]?.round ?? countReviewCycles(unit, prUrl) + 1)
        && !(replay && !prior.length && round === countReviewCycles(unit, prUrl, true) + 1))
      throw new Error("Review round changed before request");
    (unit.requestedReviews ??= []).push({ ...event.request, at });
    unit.changedAt = at;
    return unit;
  }
  if (event.type === "pr-finding") {
    const { prUrl, id, head, disposition, pending } = event.answer;
    if (unit.state !== "pr-open" || currentPrUrl(unit) !== prUrl || !/^[a-f0-9]{40}$/.test(head) || !/^[\w-]+$/.test(id) ||
        !["fixed", "rebutted", "filed"].includes(disposition) || (pending !== undefined && pending !== true))
      throw new Error("Finding answer requires the unit's current open PR, head and a disposition");
    const same = (f: FindingAnswer) => f.prUrl === prUrl && f.id === id;
    const confirmed = unit.prFindings?.find(f => same(f) && !f.pending);
    // A filed finding that later blocks can still be fixed or rebutted.
    if (confirmed && (confirmed.disposition !== "filed" || disposition === "filed")) throw new Error(`Finding ${id} is already answered`);
    unit.prFindings = [...(unit.prFindings ?? []).filter(f => !same(f) || (!f.pending && pending)), event.answer];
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
        (historical ? event.deploy.fix !== plan.close.fix || !Array.isArray(event.deploy.checks) : !matchesDeploy(plan.close, event.deploy) && !acceptedDeploy(plan.close, event.deploy)) ||
        (!legacyWalk && !retry && unit.state !== (plan.close.need === "hosted-walk" ? "awaiting-deploy" : "verified"))) {
      throw new Error("Deployment does not match this verification");
    }
    unit.deploy = { ...event.deploy, id: event.id, at };
    delete unit.deployHolds;
    delete unit.walkFailures;
    delete unit.note;
    unit.state = legacyWalk || plan.close.need === "hosted-walk" ? "walk-queued" : "verified";
    unit.changedAt = at;
    return unit;
  }
  if (event.type === "deploy-walk") {
    const close = unit.triage.evidence?.verifyPlan?.close;
    required(event.id, "deployment ID");
    required(event.tool, "walk tool");
    const deploy = { fix: close?.fix ?? "", checks: [], byWalk: event.tool };
    // A plan with no deployment target goes to the walk once its proof stands, without holding first.
    const due = close?.untargeted ? unit.state === "held" || unit.state === (close.need === "hosted-walk" ? "awaiting-deploy" : "verified")
      : unit.state === "held" && (unit.deployHolds ?? 0) >= DEPLOY_HOLD_LIMIT;
    if (unit.triage.verdict !== "verify" || !close || unit.deploy || !due ||
        unit.parked?.some(p => p.ref !== unit.deployPrompt?.ref) || !walkDeploy(close, deploy))
      throw new Error("No unconfirmed deployment to walk");
    withdrawDeployPrompt(unit, close.untargeted ? UNTARGETED_WALK : "A principal-machine walk confirms the deployment instead.", at);
    unit.deploy = { ...deploy, id: event.id, at };
    delete unit.deployHolds;
    delete unit.walkFailures;
    delete unit.note;
    unit.state = "walk-queued";
    unit.changedAt = at;
    return unit;
  }
  if (event.type === "deploy-withdraw") {
    required(event.why, "reason");
    // A question asked under a plan with no deployment target can be withdrawn in any state, held count or not.
    if ((!(unit.state === "held" && unit.deployHolds !== undefined) && !noDeployTarget(unit.triage.evidence?.verifyPlan?.close)) ||
        !unit.parked?.some(p => p.ref === unit.deployPrompt?.ref)) throw new Error("No open deploy question to withdraw");
    withdrawDeployPrompt(unit, event.why, at);
    delete unit.deployHolds;
    unit.changedAt = at;
    return unit;
  }
  if (event.type === "walk-failed") {
    if (unit.state !== "walk-queued" || unit.deploy?.id !== event.id) throw new Error("No matching deployed walk");
    required(event.reason, "reason");
    unit.walkFailures = (unit.walkFailures ?? 0) + 1;
    unit.changedAt = at;
    return unit;
  }
  if (event.type === "walk-not-visible") {
    if (unit.state !== "walk-queued" || unit.deploy?.id !== event.id || !unit.triage.verifyPr) throw new Error("No matching deployed walk");
    required(event.slotId, "Chrome slot ID");
    required(event.reason, "reason");
    if (event.reason.length > 1000 || /[\r\n]/.test(event.reason)) throw new Error("Invalid not-visible reason");
    unit.notVisible = { pr: unit.triage.verifyPr, reason: event.reason, at };
    unit.changedAt = at;
    return unit;
  }
  if (event.type === "accept-test") {
    if (!notVisibleWalk(unit) || unit.notVisible!.accepted) throw new Error("No not-visible walk to accept a test for");
    required(event.quote, "quote");
    if (event.source !== "issue-comment" && event.source !== "transcript") throw new Error("Invalid accept-test source");
    if (event.deploy !== undefined && (event.deploy !== true || !unit.deploy?.byWalk)) throw new Error("No deployment walk to accept a deployment for");
    unit.notVisible = { ...unit.notVisible!, accepted: { quote: event.quote, source: event.source, at, ...(event.deploy && { deploy: true as const }) } };
    unit.changedAt = at;
    return unit;
  }
  if (event.type === "walk" || event.type === "walk-violation") {
    if (unit.state !== "walk-queued" || !unit.deploy || unit.deploy.id !== event.id || (unit.parked?.length && event.type === "walk") ||
        (!historical && unit.triage.evidence?.verifyPlan?.close?.need !== "hosted-walk" && !unit.deploy.byWalk)) throw new Error("No matching deployed walk");
    required(event.slotId, "Chrome slot ID");
    if (event.type === "walk-violation") {
      unit.state = "escalated";
      unit.note = { reason: "Walk write restrictions violated or unverifiable. Owner review required before a new walk.", needsOwner: true };
      unit.changedAt = at;
      return unit;
    }
    if (!validWalkRecord(event.record, unit.triage.evidence?.verifyPlan?.close?.walkWrites))
      throw new Error("Missing walk evidence or violation of read-only or staging write restrictions");
    unit.walk = { slotId: event.slotId, record: event.record, at };
    const close = unit.triage.evidence?.verifyPlan?.close;
    if (event.record.passed && unit.deploy.byWalk && !(close && confirmsDeploy(close, event.record))) {
      unit.state = "escalated";
      unit.note = { reason: `Walk did not confirm production deployment of ${unit.deploy.fix} on ${close?.deploy?.hosts?.join(", ") || "a configured production host"}. Close manually.`, needsOwner: true };
      unit.changedAt = at;
      return unit;
    }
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
      if (!canKeepVerification(unit, event.plan) && !keepsProofForWalk(unit, event.plan)) throw new Error(`Verification plan changed for ${key}`);
      evidence.verifyPlan = event.plan;
      if (unit.deployPrompt && event.plan.close?.untargeted) withdrawDeployPrompt(unit, UNTARGETED_WALK, at);
    }
    evidence.verifySource = "explicit-pr";
    return unit;
  }
  if (event.type === "refuse" || event.type === "permit" || event.type === "ask" || event.type === "resume") return hold(unit, event, historical, replay);
  if (event.type === "escalate") {
    if (inFlight(unit)) throw new Error(`${key} is in flight`);
    required(event.reason, "reason");
    // A verification escalated while its deployment or walk is outstanding leaves closure to the owner.
    const closure = unit.triage.verdict === "verify" && (unit.deployHolds !== undefined || unit.state === "walk-queued");
    unit.state = "escalated";
    delete unit.deployHolds;
    unit.changedAt = at;
    unit.note = { reason: event.reason, ...((closure || unit.note?.needsOwner) && { needsOwner: true as const }) };
    if (event.advisorEligible && !unit.note.needsOwner) unit.note.advisorEligible = true;
    return unit;
  }
  if (event.type === "reconcile") {
    const { to, reason, prUrl, attempt } = event;
    if (to !== "merged" && to !== "closed" && to !== "held" && to !== "blocked") throw new Error("Invalid reconcile state");
    required(reason, "reason");
    if (prUrl !== undefined) required(prUrl, "prUrl");
    if (to === "blocked" && !attempt) throw new Error("Blocked reconcile requires an attempt");
    if (attempt !== undefined) checkEvidence(attempt, "attempt");
    if (event.queueSecondLook && prUrl && !unit.secondLookJob) {
      const { sha } = event.queueSecondLook;
      const duplicate = [...units.values()].some(other => repoOf(other.key) === repoOf(key) &&
        (other.secondLookJob?.prUrl === prUrl || (sha && other.secondLookJob?.sha === sha)));
      if (!duplicate) unit.secondLookJob = { prUrl, ...(sha && { sha }), failures: 0 };
    }
    const current = currentAttempt(unit);
    // GitHub moved the unit; the open attempt ends here whatever its lease says.
    if (current && inFlight(unit)) {
      current.outcome = to === "held" ? "abandoned" : to === "blocked" ? "failed" : to;
      current.finishedAt = at;
      current.reason = reason;
    }
    unit.state = to;
    if (to === "held" && reason.startsWith("Deploy held:")) unit.deployHolds = (unit.deployHolds ?? 0) + 1;
    else delete unit.deployHolds;
    if (to === "closed" || to === "held" || to === "blocked") retireCloseAsk(unit);
    unit.changedAt = at;
    unit.note = { reason, prUrl, attempt, ...(unit.note?.needsOwner && { needsOwner: true as const }) };
    return unit;
  }
  if (event.type === "mac-claim") return claimForMac(unit, event);
  if (event.type === "mac-release" || event.type === "mac-finish") {
    const lapsed = event.type === "mac-release" && event.lapsed === true && macLapsed(unit, at);
    if (!(macClaimed(unit, at) || lapsed) || unit.mac!.lease !== event.lease) throw new Error(`${key} has no live claim with lease ${event.lease}`);
    unit.changedAt = at;
    if (event.type === "mac-release") {
      required(event.reason, "reason");
      unit.mac!.ended = { at, how: "released", reason: event.reason };
      returnToFleet(unit, event.reason, at);
      return unit;
    }
    const { prUrl, head, branch, files } = event.pr;
    const pr = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/[1-9]\d*$/i.exec(prUrl);
    if (pr?.[1]!.toLowerCase() !== repoOf(key) || !/^[a-f0-9]{40}$/.test(head)) throw new Error("Invalid PR URL or head");
    required(branch, "PR branch");
    if (event.held !== undefined) required(event.held, "hold reason");
    unit.state = event.held ? "held" : "pr-open";
    if (unit.triage.verdict !== "take") unit.triage = { verdict: "take", at, reason: `Finished on the principal's machine: ${prUrl}` };
    unit.attemptsAtTriage = unit.attempts.length;
    unit.dependencyPr = { prUrl, head, branch, files: normalizeFiles(files), principal: true, mac: true };
    unit.mac!.ended = { at, how: "pr", prUrl };
    for (const refusal of Object.values(unit.refusals ?? {})) if (refusal.held) refusal.moved = true;
    delete unit.deployHolds;
    delete unit.note;
    if (event.held) unit.note = { reason: event.held, prUrl };
    return unit;
  }
  const { runId } = event;
  required(runId, "runId");
  if (event.type === "dispatch") {
    const { prRepair, prDelta } = event;
    const pr = prRepair ?? prDelta;
    if (pr) {
      const last = unit.dependencyPr ?? unit.attempts.at(-1);
      if (unit.state !== "pr-open" || !last || currentPrUrl(unit) !== pr.prUrl || unit.triage.verdict !== "take")
        throw new Error("PR run requires the unit's current open PR");
      if (unit.dependencyPr && (unit.dependencyPr.head !== pr.head || unit.dependencyPr.branch !== pr.branch))
        throw new Error("Dependency PR changed before dispatch");
      required(pr.branch, "PR branch");
      if (!/^[a-f0-9]{40}$/.test(pr.head)) throw new Error("Invalid PR head");
      if (unit.prStall?.head !== pr.head) delete unit.prStall;
      if (unit.prStall?.escalation || unit.prStall?.waiting) throw new Error("PR placement waits for a new head");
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
          !(prRepair.threadIds.length || prRepair.checks.length || prRepair.mergeIn || prRepair.block))
        throw new Error("PR repair requires a head and findings");
      if (prRepair.block !== undefined) required(prRepair.block, "blocking review run");
      prRepair.threadIds.forEach(id => required(id, "thread ID"));
      prRepair.checks.forEach(name => required(name, "check name"));
      if (prRepair.mergeIn !== undefined && (!/^[a-f0-9]{40}$/.test(prRepair.mergeIn.tip) || !Array.isArray(prRepair.mergeIn.files)))
        throw new Error("Invalid merge-in repair");
      prRepair.mergeIn?.files.forEach(file => required(file, "conflicting file"));
      if (prRepair.queueChecks !== undefined && (!Array.isArray(prRepair.queueChecks) || prRepair.queueChecks.some(name => !prRepair.checks.includes(name))))
        throw new Error("Invalid merge queue repair checks");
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
    const { batchKeys } = event;
    if (batchKeys) {
      if (batchKeys[0] !== key || batchKeys.length < 2 || new Set(batchKeys).size !== batchKeys.length)
        throw new Error("Invalid batch keys");
      const union = new Set<string>();
      const members = batchKeys.map(k => {
        const member = units.get(k);
        const paths = member?.triage.evidence?.files;
        if (!member || repoOf(k) !== repoOf(key) || member.state !== "triaged" || member.parked?.length ||
            !member.triage.batchable || !paths?.length || (k !== key && !paths.some(file => union.has(file))))
          throw new Error(`${k} cannot join this batch`);
        for (const file of paths) union.add(file);
        return member;
      });
      if (files.length !== union.size || files.some(f => !union.has(f))) throw new Error("Batch files changed before dispatch");
      const batch = { leader: key, runId };
      unit.members = members.map(({ key, triage }) => ({ key, triage }));
      for (const member of members) {
        member.batch = batch;
        member.changedAt = at;
        if (member !== unit) member.state = "batched";
      }
    }
    unit.attempts.push({ runId, host, files, leaseMs, startedAt: at, leaseUntil, ...(batchKeys && { batchKeys }), ...(route && { route }), ...(stackOn && { stackOn }), ...(verifySha && { verifySha }), ...(prRepair && { prRepair }), ...(prDelta && { prDelta }) });
    unit.state = "dispatched";
    unit.changedAt = at;
    return unit;
  }

  const attempt = currentAttempt(unit);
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
      if (!attempt.quality?.retried && (attempt.quality?.baseMoves ?? 0) < BASE_MOVES) throw new Error("Quality run has not been retried or replaced");
      required(next.escalate, "reason");
      attempt.reason = failureSummary(next.escalate);
      attempt.outcome = "failed";
      attempt.transport = true;
      attempt.finishedAt = unit.changedAt = at;
      unit.state = "escalated";
      unit.note = { reason: attempt.reason, advisorEligible: true };
      return unit;
    } else {
      required(next.host, "quality host");
      if (!/^quality-[\w-]+$/.test(next.runId) || next.runId === event.previous || attempt.quality?.retried ||
          ![next.head, next.baseSha].every(sha => /^[a-f0-9]{40}$/.test(sha)) ||
          (next.baseMoves !== undefined && (!Number.isSafeInteger(next.baseMoves) || next.baseMoves < 1))) throw new Error("Invalid quality placement");
      attempt.quality = { ...next, ...(event.previous && { retried: true }) };
    }
  }
  if (event.type === "heartbeat" && event.blocked !== undefined) {
    required(event.blocked, "blocking review");
    attempt.blocked = event.blocked;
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
      if (unit.prStall?.head !== outcome.prHead) delete unit.prStall;
    }
    // Stopped repairs and read-only reviews finish without publishing a head.
    if (pr && (outcome.prHead === undefined || outcome.prHead === pr.head))
      unit.prStall = { head: pr.head, passes: (unit.prStall?.passes ?? 0) + 1 };
    if (outcome.reason) attempt.reason = failureSummary(outcome.reason);
    // Old finish events had no babysit lease. Reconcile them immediately on restart.
    attempt.leaseUntil = outcome.babysitLeaseMs === undefined ? at : leaseEnd(at, outcome.babysitLeaseMs);
    attempt.babysitLeaseMs = outcome.babysitLeaseMs;
    attempt.prUrl = outcome.prUrl;
    if (outcome.partialChecks) attempt.partialChecks = true;
    if (outcome.builtBy !== undefined) {
      if (!Array.isArray(outcome.builtBy)) throw new Error("Invalid builder lanes");
      outcome.builtBy.forEach(lane => required(lane, "builder lane"));
      attempt.builtBy = outcome.builtBy;
    }
    checkHeadReruns(outcome.headReruns);
    if (outcome.headReruns) attempt.headReruns = outcome.headReruns;
    unit.state = "pr-open";
  } else if (outcome.type === "failed") {
    required(outcome.reason, "reason");
    // An open PR keeps its reservation: only a PR GitHub reports closed unmerged sends the unit back to triage.
    if (unit.state === "pr-open" && outcome.prClosed !== true) throw new Error("PR is still open; a babysit failure is not a finish");
    if (outcome.transport !== undefined && typeof outcome.transport !== "boolean") throw new Error("Invalid transport flag");
    attempt.reason = outcome.reason;
    if (outcome.transport) attempt.transport = true;
    if (outcome.failedChecks !== undefined) {
      if (!Array.isArray(outcome.failedChecks) || !outcome.failedChecks.length || outcome.failedChecks.length > 10) throw new Error("Invalid failed checks");
      outcome.failedChecks.forEach(c => checkEvidence(c, "failed check"));
      attempt.failedChecks = outcome.failedChecks;
    }
    checkHeadReruns(outcome.headReruns);
    if (outcome.headReruns) attempt.headReruns = outcome.headReruns;
    if (outcome.escalate) {
      unit.state = "escalated";
      unit.note = { reason: attempt.reason, prUrl: attempt.prRepair?.prUrl, ...(outcome.escalate === "advisor" && { advisorEligible: true as const }) };
    } else unit.state = "triaged";
  } else if (outcome.type === "retry-proof") {
    if (unit.state !== "dispatched" || attempt.prRepair || attempt.prDelta) throw new Error("Only a new build can retry proof");
    required(outcome.reason, "reason");
    attempt.reason = failureSummary(outcome.reason);
    unit.state = "triaged";
  } else if (outcome.type === "parked") {
    if (unit.state !== "dispatched") throw new Error("Only a running attempt can park");
    required(outcome.question, "question");
    attempt.question = outcome.question;
    if (outcome.reason) attempt.reason = failureSummary(outcome.reason);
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

  private fold(contents: Buffer, report = (line: number, message: string) => this.onCorrupt(`${this.path}:${line}: ${message}`)): Units {
    const units: Units = new Map();
    const readoptions = new Map<string, { unit: Unit; line: number }>();
    const unconfirmed = (line: number) => report(line, "skipping corrupt ledger line (unconfirmed re-adopt during a dispatched repair)");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let start = 0;
    for (let line = 1; start < contents.length; line++) {
      const newline = contents.indexOf(10, start);
      const end = newline === -1 ? contents.length : newline;
      const row = contents.subarray(start, end);
      start = end + 1;
      try {
        const event: Event = JSON.parse(decoder.decode(row));
        // A partial history can omit a repair finish. Only a later poll of the replacement
        // head after the lease expired confirms the old dispatch is historical.
        const pending = readoptions.get(event.key);
        if (pending) {
          readoptions.delete(event.key);
          const { unit, line: original } = pending;
          if (event.type === "babysit" && event.head === unit.dependencyPr!.head &&
              event.at >= unit.attempts.at(-1)!.leaseUntil) {
            let restored: Unit;
            try {
              restored = apply(new Map([[event.key, unit]]), event, true);
            } catch (error) {
              unconfirmed(original);
              throw error;
            }
            units.set(event.key, restored);
            continue;
          }
          unconfirmed(original);
        }
        if (event.type === "adopt") {
          const prior = units.get(event.key);
          if (prior?.state === "dispatched" && prior.dependencyPr && prior.dependencyPr.head !== event.pr.head &&
              currentAttempt(prior)?.prRepair) {
            const historical: Unit = { ...prior, state: "pr-open", attemptsAtTriage: prior.attempts.length };
            readoptions.set(event.key, { unit: apply(new Map([[event.key, historical]]), event, true), line });
            continue;
          }
        }
        if (event.type === "dispatch") {
          try {
            event.files = normalizeFiles(event.files);
          } catch {
            // Older ledgers accepted paths we now refuse. Never drop a reservation during replay.
            report(line, "treating invalid file list as unknown");
            event.files = [];
          }
        }
        apply(units, event, true);
      } catch (error) {
        report(line, `skipping corrupt ledger line (${error})`);
      }
    }
    for (const { line } of readoptions.values()) unconfirmed(line);
    // Fold the whole history first so later walk, approval and terminal events retain their original meaning.
    for (const unit of units.values()) {
      if (!legacyClose(unit) || terminal(unit.state) || inFlight(unit) || unit.note) continue;
      unit.state = "held";
      unit.note = { reason: "Legacy close plan needs re-verification under the current policy" };
    }
    return units;
  }

  private async locked<T>(action: (units: Units, fd: number, contents: Buffer) => T): Promise<T> {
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
          return action(this.fold(contents), fd, contents);
        } finally {
          closeSync(fd);
        }
      } finally {
        lock.release();
      }
    }
  }

  /** Why the next load would not apply `record` as the line after `contents`, if it would not. */
  private replayRejects(contents: Buffer, record: string): string | undefined {
    const appended = Buffer.concat([contents, Buffer.from(record)]);
    let last = 0;
    for (let newline = appended.indexOf(10); newline !== -1; newline = appended.indexOf(10, newline + 1)) last++;
    let rejected: string | undefined;
    this.fold(appended, (line, message) => { if (line === last) rejected = message; });
    return rejected;
  }

  private record(key: string, change: Change, options?: { expectedRun?: string }): Promise<Unit>;
  private record(key: string, change: Change, options: { when: (unit: Unit) => boolean }): Promise<Unit | undefined>;
  private record(key: string, change: Change, { expectedRun, when }: { expectedRun?: string; when?: (unit: Unit) => boolean } = {}) {
    return this.locked((units, fd, contents) => {
      if (when) {
        const current = units.get(key);
        if (!current || !when(current)) return;
      }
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
          const conflicts = overlapping(units, key, event.files, event.at, event.stackOn, event.clearOf);
          if (conflicts.length) throw new Error(`File conflict with ${conflicts.map(u => u.key).join(", ")}`);
        }
      }
      const stalled = event.type === "retry" ? units.get(key)?.prStalled : undefined;
      const unit = apply(units, event);
      // Isolate a partial final record left by an interrupted writer without changing it.
      const record = (contents.length > 0 && contents.at(-1) !== 10 ? "\n" : "") + JSON.stringify(event) + "\n";
      const rejected = this.replayRejects(contents, record);
      if (rejected) throw new Error(`Replay would reject this ${event.type} for ${key}: ${rejected}`);
      appendFileSync(fd, record);
      fsyncSync(fd);
      if (stalled && unit.state === "pr-open") {
        const path = prHoldsPath(repoOf(key), this.path);
        const holds = readHolds(path);
        const hold = holds.get(key);
        if (hold?.prUrl === stalled.prUrl && hold.head === stalled.head && hold.key === stalled.key) {
          hold.since = event.at;
          writeHolds(path, holds);
        }
      }
      return unit;
    });
  }

  /** `held` records the adoption held for that reason instead of open for tending. */
  adoptDependencyPr(key: string, pr: DependencyPr, held?: string) {
    return this.record(key, { type: "adopt", pr, ...(held && { held }) });
  }

  reserveReview(key: string, request: RequestedReview) {
    return this.record(key, { type: "request-review", request });
  }

  answerFinding(key: string, answer: FindingAnswer) {
    return this.record(key, { type: "pr-finding", answer });
  }

  recordQueue(key: string, prUrl: string, head: string, removedFor?: string, found: Pick<PrQueue, "checks" | "conflict"> = {}) {
    return this.record(key, { type: "pr-queue", prUrl, head, removedFor, ...found });
  }

  /** Recorded before the queue request, so a lost response still counts against the PR's queue budgets. */
  recordEnqueue(key: string, prUrl: string, head: string, queuedAt: number, rerun?: string[]) {
    return this.record(key, { type: "pr-enqueue", prUrl, head, queuedAt, ...(rerun?.length && { rerun }) });
  }

  holdQueue(key: string, hold: QueueHold) {
    return this.record(key, { type: "queue-hold", prUrl: hold.prUrl, head: hold.head, hold });
  }

  /** Lifts the PR's queue hold and withdraws its question if still unanswered. `reset` checks get their reruns back. */
  releaseQueue(key: string, prUrl: string, head: string, why: string, reset: string[] = []) {
    return this.record(key, { type: "queue-release", prUrl, head, why, ...(reset.length && { reset }) });
  }

  recordRerun(key: string, prUrl: string, head: string, checks: string[], runId?: string) {
    return this.record(key, { type: "pr-rerun", prUrl, head, checks, ...(runId && { runId }) });
  }

  ciPassed(key: string, prUrl: string, head: string) {
    return this.record(key, { type: "pr-ci-passed", prUrl, head });
  }

  seeHead(key: string, prUrl: string, head: string, seenAt: number) {
    return this.record(key, { type: "pr-head-seen", prUrl, head, seenAt });
  }

  clearPrStall(key: string, prUrl: string, head: string, limit: number, monitorRef?: string) {
    return this.record(key, { type: "babysit", prUrl, head, limit, monitorRef });
  }

  /** A hold counts passes under `holdKey`, which defaults to the reason itself. No reason clears the stall. */
  babysit(key: string, prUrl: string, head: string, limit: number, reason?: string, hold = false, holdKey?: string) {
    return this.record(key, { type: "babysit", prUrl, head, limit, reason, ...(hold && { hold }), ...(holdKey && { holdKey }) });
  }

  /** Records the unit's current PR hold as stalled. Without a hold, the unit is no longer stalled. */
  stallPr(key: string, hold?: PrHold) {
    return this.record(key, { type: "pr-stalled", ...(hold && { hold }) });
  }

  private triageChange({ verdict, ...details }: Triage): Change {
    const { attempt, evidence } = details;
    return {
      type: "triage", verdict, ...details, attempt: capped(attempt), code: TRIAGE_CODE,
      ...(evidence && {
        evidence: { ...evidence, prSearch: capped(evidence.prSearch), mainRead: capped(evidence.mainRead), files: normalizeFiles(evidence.files) },
      }),
    };
  }

  triage(key: string, verdict: Verdict, details: Omit<Triage, "verdict"> = {}) {
    return this.record(key, this.triageChange({ verdict, ...details }));
  }

  retriage(key: string, result: Triage | { error: string }, when: (unit: Unit) => boolean) {
    const change: Change = "error" in result ? { type: "retriage-failed", error: result.error } : this.triageChange(result);
    return this.record(key, change, { when });
  }

  deployed(key: string, sha: string, deploy: Deployment) {
    return this.record(key, { type: "deploy", sha, deploy, id: crypto.randomUUID() });
  }

  /** Queue a walk on the principal machine to confirm a deployment no check run confirmed. */
  deployWalk(key: string, tool: string) {
    return this.record(key, { type: "deploy-walk", tool, id: crypto.randomUUID() });
  }

  /** Withdraw an open deploy question ahead of a fresh triage. The principal's answers stay. */
  withdrawDeploy(key: string, why: string) {
    return this.record(key, { type: "deploy-withdraw", why });
  }

  walkFailed(key: string, id: string, reason: string) {
    return this.record(key, { type: "walk-failed", id, reason });
  }

  walkNotVisible(key: string, id: string, slotId: string, reason: string) {
    return this.record(key, { type: "walk-not-visible", id, slotId, reason });
  }

  /**
   * The principal's ruling that a not-visible walk's fix may close on the merged PR's fail-before test instead. With
   * `deploy`, a deployment walk's deployment is accepted on the same words.
   */
  async acceptTest(key: string, ruling: Ruling, deploy = false) {
    if (!isRuling(ruling, "answer") || ruling.ref !== acceptTestRef(key) || ruling.source === "isa")
      throw new Error(`accepting a test needs the principal's verified words for ${key}`);
    return this.record(key, { type: "accept-test", quote: ruling.quote, source: ruling.source, ...(deploy && { deploy: true as const }) });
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

  priority(key: string, rank: number) {
    return this.record(key, { type: "priority", rank });
  }

  dispatch(key: string, { runId, host, files = [], leaseMs, route, stackOn, verifySha, prRepair, prDelta, batchKeys, clearOf }: Omit<Dispatch, "files"> & { files?: string[]; clearOf?: string[] }) {
    return this.record(key, { type: "dispatch", runId, host, files, leaseMs, ...(batchKeys && { batchKeys }), ...(route && { route }), ...(stackOn && { stackOn }), ...(verifySha && { verifySha }), ...(prRepair && { prRepair }), ...(prDelta && { prDelta }), ...(clearOf?.length && { clearOf }) });
  }

  escalate(key: string, reason: string, advisorEligible = false) {
    return this.record(key, { type: "escalate", reason: failureSummary(reason), ...(advisorEligible && { advisorEligible: true as const }) });
  }

  continueEscalation(key: string, ref: string, reason: string, choice: "retry" | "skip" | "wait") {
    return this.record(key, { type: "continue", ref, reason, choice });
  }

  retry(key: string, reason: string, limit?: number) {
    return this.record(key, { type: "retry", reason, limit });
  }

  /** GitHub's view wins: issue closed, PR merged or closed by someone else, or a hold label. */
  reconcile(key: string, to: Reconciled, { reason, prUrl, attempt, queueSecondLook }: Reconciliation, expectedRun?: string) {
    return this.record(key, { type: "reconcile", to, reason, ...(prUrl && { prUrl }), ...(attempt && { attempt: capped(attempt) }),
      ...(queueSecondLook && { queueSecondLook }) }, { expectedRun });
  }

  startLook(key: string, prUrl: string, run: LookRun) {
    return this.record(key, { type: "look-start", prUrl, ...run });
  }

  finishLook(key: string, runId: string, result: LookResult) {
    return this.record(key, { type: "look-result", runId, result });
  }

  publishedLook(key: string, runId: string) {
    return this.record(key, { type: "look-published", runId });
  }

  unfiledLook(key: string, runId: string, findings: string[]) {
    return this.record(key, { type: "look-unfiled", runId, findings });
  }

  heartbeat(key: string, runId: string, blocked?: string) {
    return this.record(key, { type: "heartbeat", runId, ...(blocked !== undefined && { blocked: failureSummary(blocked) }) });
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
    if (outcome.type === "failed") outcome = { ...outcome, reason: failureSummary(outcome.reason), ...(outcome.failedChecks && { failedChecks: outcome.failedChecks.map(cappedTail) }) };
    if (outcome.type === "pr-open") outcome = { ...outcome, babysitLeaseMs: outcome.babysitLeaseMs ?? this.babysitLeaseMs };
    return this.record(key, { type: "finish", runId, outcome, verifyFormat: outcome.type === "verification" ? "assertions" : undefined });
  }

  /** The clock lease liveness is read against. */
  clock() {
    return this.now();
  }

  /** `when` runs under the ledger lock; a false answer claims nothing. */
  macClaim(key: string, claim: Omit<Extract<Change, { type: "mac-claim" }>, "type">, when: (unit: Unit) => boolean) {
    return this.record(key, { type: "mac-claim", ...claim }, { when });
  }

  macRelease(key: string, lease: string, reason: string) {
    return this.record(key, { type: "mac-release", lease, reason });
  }

  /** Ends a claim whose lease ran out, putting back what it took. Nothing to do when it was reclaimed or ended meanwhile. */
  macLapse(key: string, lease: string) {
    return this.record(key, { type: "mac-release", lease, reason: "the lease ran out", lapsed: true },
      { when: unit => macLapsed(unit, this.now()) && unit.mac!.lease === lease && !terminal(unit.state) });
  }

  macFinish(key: string, lease: string, pr: DependencyPr, held?: string) {
    return this.record(key, { type: "mac-finish", lease, pr, ...(held && { held }) });
  }

  refuse(key: string, o: { fingerprint: string; action: string; target?: string; repo?: string; reason: string; held?: PushHeld }) {
    return this.record(key, { type: "refuse", ...o });
  }

  /** Lift a refusal. Only a permit token from ruling.ts (the principal's verified yes to that action) is accepted. */
  async permit(key: string, ruling: Ruling) {
    if (!isRuling(ruling, "permit")) throw new Error("a permit needs the principal's verified approval from ruling.approvalFor");
    return this.record(key, { type: "permit", fingerprint: ruling.ref, quote: ruling.quote, source: ruling.source });
  }

  ask(key: string, ref: string, reason: string, policy?: "close", release?: ReleaseScope) {
    return this.record(key, { type: "ask", ref, reason, policy, ...(release && { release }) });
  }

  askWalk(key: string, ref: string, reason: string) {
    return this.record(key, { type: "ask", ref, reason, walk: true });
  }

  recordAdvice(key: string, ref: string, question: string, decision: string) {
    return this.record(key, { type: "advice", ref, question, decision });
  }

  /** Resume a question. Only an answer token from ruling.ts (the principal's verified words) is accepted. `choice`: the listed option those words were taken as. */
  async resume(key: string, ruling: Ruling, choice?: string) {
    if (!isRuling(ruling, "answer")) throw new Error("a resume needs the principal's verified answer from ruling.answerFor");
    const asked = (await this.get(key))?.parked?.find(p => p.ref === ruling.ref);
    if (asked?.release && !ruling.release) throw new Error("an off-limits release needs the principal's affirmative ruling from ruling.releaseFor");
    return this.record(key, { type: "resume", ref: ruling.ref, quote: ruling.quote, source: ruling.source, ...(choice && { choice }) });
  }

  async waiveFailBefore(key: string, ruling: Ruling) {
    if (!isRuling(ruling, "answer") || ruling.ref !== failBeforeRef(key) || ruling.source === "isa")
      throw new Error(`a fail-before waiver needs the principal's verified words for ${key}`);
    return this.record(key, { type: "waive-fail-before", quote: ruling.quote, source: ruling.source });
  }

  /** A different caller may omit the restricted diff or add one, but a standing refusal still covers the push. */
  async refusal(fingerprint: string, push?: { repo: string; branch: string }) {
    let latest: { key: string; fingerprint: string; action: string; reason: string; at: number } | null = null;
    for (const unit of this.peek()) {
      for (const [ref, refusal] of Object.entries(unit.refusals ?? {})) {
        if (refusal.permit || (latest && refusal.at <= latest.at)) continue;
        if (ref !== fingerprint && !(push && refusal.action === "push" && refusal.repo?.toLowerCase() === push.repo.toLowerCase()
          && refusal.target === push.branch)) continue;
        latest = { key: unit.key, fingerprint: ref, action: refusal.action, reason: refusal.reason, at: refusal.at };
      }
    }
    return latest;
  }

  /** Read without the ledger lock or write access. A torn last line is skipped during replay. */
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
        if (terminal(unit.state) || unit.state === "batched" || (unit.parked?.length && !parkedAndExpired(unit, at))) continue;
        if (!inFlight(unit)) {
          due.push(unit);
          continue;
        }
        const attempt = currentAttempt(unit);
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
