/** Coordinator-only orchestration settings in fleet-repos.json. See ORCHESTRATOR.md for the migration example. */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, posix } from "node:path";
import { invariant } from "../../TOOLS/Invariant";
import { WORKERS } from "../../TOOLS/lib/WorkerLanes";
import { expandPathFrom } from "../../TOOLS/Paths";
import { advisorTimeoutMs } from "./advisor-input";
import { checkedProof, type ProofConfig } from "./close-proof";
import { reposFile } from "./repo";

type DependencyPrs = { branchPrefixes: string[]; authors?: string[] };
/** `judgeModel` and a delta review's `model` route name one of these TOOLS/Inference.ts run levels. */
export const INFERENCE_LEVELS = ["low", "medium", "high", "max"] as const;
function inferenceLevel(value: unknown, label: string): asserts value is typeof INFERENCE_LEVELS[number] {
  invariant(INFERENCE_LEVELS.some(level => level === value), `${label} must be an inference level: ${INFERENCE_LEVELS.join(", ")}`);
}
export type DeltaRoute = { lane: string } | { model: string };
export type DeltaReview = { lane: string; name: string; fallbacks?: DeltaRoute[] };
export type MergeGate = {
  maxRounds?: number;
  /** `waitMinutes`: how long a head short of reviews goes without a new review before Fleet asks. */
  requestReview?: { comment?: string; reviewers?: string[]; waitMinutes?: number };
  queueDepth?: number;
  queueReruns?: number;
  queueEntriesPerDay?: number;
  verifyChangedTests?: boolean;
  stalledPasses?: number;
  stickyBots?: string[];
  ignoreBots?: string[];
  deltaReview?: DeltaReview;
  reviewers?: string[];
  exactHead?: boolean;
  verdicts?: { pattern: string; name: string; minSha?: number }[];
  /** Reviews posted as PR comments. `head` captures the reviewed commit; text after it that misses `pass` blocks merge. */
  commentReviews?: { author: string; head: string; pass: string }[];
  blockingSeverity?: string[];
};
/** Issues filed from a feedback widget: the label it applies, and a title pattern whose first group names the app area. */
export type Feedback = { label: string; titlePrefix?: string };
/** Where a repo's workspaces live, each a path whose `*` segments match one folder name. */
export const DEFAULT_AREAS = ["apps/*", "packages/*"];
export const DEFAULT_BUILD_LANES = ["opus", "sonnet"] as const;
export const VERIFY_LANES = ["opus", "sonnet"] as const;
export const WORKTREE_LANES = DEFAULT_BUILD_LANES;
export const SECOND_LOOK_LANES = ["opus", "sonnet", "astra", "sol"] as const;
export type RepoOrchestration = {
  repo: string; proof?: ProofConfig; clone: string; priority: string[]; batching?: boolean; hold: string[]; slots: string[];
  rulesFile?: string; offLimits?: string[]; macOnly?: string[]; macLabels?: string[]; contextOnly?: string[]; dependencyPrs?: DependencyPrs; mergeGate?: MergeGate;
  advisor?: string[] | string[][]; advisorTimeoutMs?: number; memorySearch?: string[];
  secondLook?: false | { lanes: string[] }; buildLanes?: string[]; retriage?: Retriage; feedback?: Feedback; areas?: string[];
  /** Patterns for existing tests that can run only on the Mac, which no box is sent. `macOnly` is unrelated: files only the Mac may change. */
  macTests?: string[];
  /** Hours one hold may stand on one PR head before the unit is reported stalled. */
  stalledHours?: number;
};
/** How many stale blocked units each live pass triages again, and how old their last triage must be. */
export type Retriage = { perPass: number; olderThanMs: number };
export const RETRIAGE: Retriage = { perPass: 5, olderThanMs: 3 * 86_400_000 };
export type OrchestrateConfig = { pollIntervalSec: number; digestAt: string; repos: RepoOrchestration[]; judgeModel?: string };

const SLUG = /^[A-Za-z0-9][A-Za-z0-9-]*\/[\w.][\w.-]*$/;
const LANE = /^[a-z0-9][a-z0-9_-]*$/;
export const SLOT_NAME = /^[a-z0-9][a-z0-9:._-]*$/;

function strings(value: unknown, label: string): string[] {
  invariant(Array.isArray(value) && value.every(v => typeof v === "string" && v.trim()), `${label} must be a list of names`);
  return value as string[];
}

/** Exact files only: a pattern or a folder could hand this machine a change the principal did not name. */
function macOnly(value: unknown, offLimits: unknown, label: string): string[] {
  const prefixes = Array.isArray(offLimits) ? strings(offLimits, label).map(p => p.replace(/\/+$/, "")) : [];
  return strings(value, label).map(file => {
    invariant(!/[*?[\]{}\\\0]/.test(file) && !file.startsWith("/") && !file.endsWith("/") && file !== "." && file !== ".." &&
      posix.normalize(file) === file && !file.startsWith("../"), `${label} entries must be exact repo-relative file paths, got ${file}`);
    invariant(prefixes.some(prefix => file === prefix || file.startsWith(`${prefix}/`)), `${label} entry ${file} is not covered by an offLimits entry`);
    return file;
  });
}

const relativePattern = (pattern: string) => pattern.split("/").every(part => part && part !== "." && part !== "..");

function macTests(value: unknown, label: string): string[] {
  const patterns = strings(value, label).map(p => p.trim());
  // Bun.Glob reads a leading ! as "every other file", which would excuse all the tests.
  invariant(patterns.every(p => relativePattern(p) && !p.startsWith("!")), `${label} needs repo-relative test file patterns such as apps/web/e2e/*.spec.ts`);
  return patterns;
}

function command(value: unknown, label: string): string[] {
  invariant(Array.isArray(value) && typeof value[0] === "string" && value[0].trim(),
    `${label} needs a non-empty argv array starting with an executable`);
  value.forEach((arg, i) => invariant(typeof arg === "string" && !arg.includes("\0"),
    `${label}[${i}] must be a string without NUL characters`));
  return value;
}

function advisorCommands(value: unknown, label: string): string[] | string[][] {
  if (Array.isArray(value) && Array.isArray(value[0]))
    return value.map((argv, i) => command(argv, `${label}[${i}]`));
  return command(value, label);
}

export function secondLookLanes(repo: RepoOrchestration): readonly string[] {
  return repo.secondLook === false ? [] : repo.secondLook?.lanes ?? SECOND_LOOK_LANES;
}

function secondLook(value: unknown, label: string): RepoOrchestration["secondLook"] {
  if (value === false) return false;
  invariant(value && typeof value === "object" && "lanes" in value, `${label} needs lanes`);
  const lanes = strings(value.lanes, `${label} lanes`);
  invariant(lanes.every(lane => SECOND_LOOK_LANES.some(name => name === lane)),
    `${label} accepts only box worktree lanes (${SECOND_LOOK_LANES.join(", ")})`);
  return { lanes };
}

function buildLanes(value: unknown, label: string) {
  const lanes = strings(value, label);
  invariant(lanes.length > 0, `${label} needs at least one builder lane`);
  invariant(new Set(lanes).size === lanes.length, `${label} must not repeat a builder lane`);
  const available = Object.keys(WORKERS).filter(name => WORKERS[name]!.runner !== "gemini");
  invariant(lanes.every(lane => LANE.test(lane) && Object.hasOwn(WORKERS, lane) && WORKERS[lane]!.runner !== "gemini"),
    `${label} must name Fleet builder lanes (${available.join(", ")})`);
  return lanes;
}

/** A span such as `3d` or `12h`, in milliseconds. */
export function durationMs(text: string): number | undefined {
  const match = /^([1-9]\d*)([hd])$/.exec(text);
  return match ? Number(match[1]) * (match[2] === "d" ? 86_400_000 : 3_600_000) : undefined;
}

function retriage(value: unknown, label: string): Retriage {
  invariant(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object`);
  const { perPass = RETRIAGE.perPass, olderThan } = value as Record<string, unknown>;
  invariant(typeof perPass === "number" && Number.isSafeInteger(perPass) && perPass >= 0, `${label} perPass must be a nonnegative integer`);
  const olderThanMs = olderThan === undefined ? RETRIAGE.olderThanMs : typeof olderThan === "string" ? durationMs(olderThan) : undefined;
  invariant(olderThanMs !== undefined, `${label} olderThan must be a span such as 3d or 12h`);
  return { perPass, olderThanMs };
}

function dependencyPrs(value: unknown, label: string): DependencyPrs {
  invariant(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object`);
  const { branchPrefixes, authors } = value as Record<string, unknown>;
  const prefixes = strings(branchPrefixes, `${label} branchPrefixes`);
  invariant(prefixes.length > 0, `${label} needs at least one branch prefix`);
  return { branchPrefixes: prefixes, ...(authors !== undefined && { authors: strings(authors, `${label} authors`) }) };
}

function checkedPattern(value: unknown, label: string): string {
  invariant(typeof value === "string" && value.trim(), `${label} must be a nonempty pattern`);
  try { new RegExp(value, "i"); }
  catch { throw new Error(`${label} must be a valid regular expression`); }
  return value;
}

export function reviewerLogins(value: unknown, label = "reviewers"): string[] {
  const logins = strings(value, label).map(login => login.trim());
  invariant(logins.length > 0 && logins.every(login => /^[\w-]+(?:\[bot\])?$/i.test(login)), `${label} needs GitHub reviewer logins`);
  return logins;
}

function feedback(value: unknown, label: string): Feedback {
  invariant(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object`);
  const { label: name, titlePrefix } = value as Record<string, unknown>;
  invariant(typeof name === "string" && name.trim(), `${label} needs the label the feedback widget applies`);
  return { label: name.trim(), ...(titlePrefix !== undefined && { titlePrefix: checkedPattern(titlePrefix, `${label} titlePrefix`) }) };
}

function areas(value: unknown, label: string): string[] {
  const patterns = strings(value, label).map(p => p.trim().replace(/\/+$/, ""));
  invariant(patterns.length > 0 && patterns.every(relativePattern),
    `${label} needs repo-relative folder patterns such as apps/*`);
  return patterns;
}

function mergeGate(value: unknown, label: string): MergeGate {
  invariant(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object`);
  const { reviewers, exactHead, verdicts, blockingSeverity, maxRounds, requestReview, queueDepth, queueReruns, queueEntriesPerDay, deltaReview,
    verifyChangedTests, stalledPasses, stickyBots, ignoreBots, commentReviews } = value as Record<string, unknown>;
  const gate: MergeGate = {};
  if (verifyChangedTests !== undefined) {
    invariant(typeof verifyChangedTests === "boolean", `${label} verifyChangedTests must be boolean`);
    gate.verifyChangedTests = verifyChangedTests;
  }
  if (stalledPasses !== undefined) {
    invariant(typeof stalledPasses === "number" && Number.isSafeInteger(stalledPasses) && stalledPasses > 0, `${label} stalledPasses must be a positive integer`);
    gate.stalledPasses = stalledPasses;
  }
  if (stickyBots !== undefined)
    gate.stickyBots = Array.isArray(stickyBots) && !stickyBots.length ? [] : reviewerLogins(stickyBots, `${label} stickyBots`);
  if (ignoreBots !== undefined)
    gate.ignoreBots = Array.isArray(ignoreBots) && !ignoreBots.length ? [] : reviewerLogins(ignoreBots, `${label} ignoreBots`);
  if (maxRounds !== undefined) {
    invariant(typeof maxRounds === "number" && Number.isSafeInteger(maxRounds) && maxRounds >= 0, `${label} maxRounds must be a nonnegative integer`);
    gate.maxRounds = maxRounds;
  }
  if (requestReview !== undefined) {
    const at = `${label} requestReview`;
    invariant(requestReview && typeof requestReview === "object" && !Array.isArray(requestReview), `${at} must be an object`);
    const { comment, reviewers, waitMinutes } = requestReview as Record<string, unknown>;
    invariant(comment !== undefined || reviewers !== undefined, `${at} needs a comment or reviewers`);
    gate.requestReview = {};
    if (comment !== undefined) {
      invariant(typeof comment === "string" && comment.trim() && !comment.includes("\0"), `${at} needs a nonempty comment`);
      gate.requestReview.comment = comment.trim();
    }
    if (reviewers !== undefined) gate.requestReview.reviewers = reviewerLogins(reviewers, `${at} reviewers`);
    if (waitMinutes !== undefined) {
      invariant(typeof waitMinutes === "number" && Number.isSafeInteger(waitMinutes) && waitMinutes >= 0, `${at} waitMinutes must be a nonnegative integer`);
      gate.requestReview.waitMinutes = waitMinutes;
    }
  }
  if (queueDepth !== undefined) {
    invariant(typeof queueDepth === "number" && Number.isSafeInteger(queueDepth) && queueDepth > 0, `${label} queueDepth must be a positive integer`);
    gate.queueDepth = queueDepth;
  }
  if (queueReruns !== undefined) {
    invariant(typeof queueReruns === "number" && Number.isSafeInteger(queueReruns) && queueReruns >= 0, `${label} queueReruns must be a nonnegative integer`);
    gate.queueReruns = queueReruns;
  }
  if (queueEntriesPerDay !== undefined) {
    invariant(typeof queueEntriesPerDay === "number" && Number.isSafeInteger(queueEntriesPerDay) && queueEntriesPerDay > 0,
      `${label} queueEntriesPerDay must be a positive integer`);
    gate.queueEntriesPerDay = queueEntriesPerDay;
  }
  if (deltaReview !== undefined) {
    invariant(deltaReview && typeof deltaReview === "object" && !Array.isArray(deltaReview), `${label} deltaReview must be an object`);
    const { lane, name, fallbacks } = deltaReview as Record<string, unknown>;
    invariant(typeof lane === "string" && LANE.test(lane), `${label} deltaReview needs a lane`);
    invariant(typeof name === "string" && name.trim() && !/[\r\n\0]/.test(name), `${label} deltaReview needs a single-line name`);
    gate.deltaReview = { lane, name: name.trim() };
    if (fallbacks !== undefined) {
      const at = `${label} deltaReview.fallbacks`;
      invariant(Array.isArray(fallbacks), `${at} must be a list`);
      invariant(fallbacks.length <= 2, `${at} allows at most two entries because the ledger limits each head to three attempts`);
      gate.deltaReview.fallbacks = fallbacks.map((route, i) => {
        invariant(route && typeof route === "object" && !Array.isArray(route) && Object.keys(route).length === 1 &&
          ("lane" in route || "model" in route), `${at}[${i}] needs exactly one of lane or model`);
        if ("lane" in route) {
          invariant(typeof route.lane === "string" && LANE.test(route.lane), `${at}[${i}].lane must be a Worker lane`);
          return { lane: route.lane };
        }
        inferenceLevel(route.model, `${at}[${i}].model`);
        return { model: route.model };
      });
    }
  }
  if (reviewers !== undefined) gate.reviewers = strings(reviewers, `${label} reviewers`).map(s => s.trim());
  if (exactHead !== undefined) {
    invariant(typeof exactHead === "boolean", `${label} exactHead must be boolean`);
    gate.exactHead = exactHead;
  }
  if (verdicts !== undefined) {
    invariant(Array.isArray(verdicts), `${label} verdicts must be a list`);
    gate.verdicts = verdicts.map((rule, i) => {
      const at = `${label} verdicts[${i}]`;
      invariant(rule && typeof rule === "object" && !Array.isArray(rule), `${at} must be an object`);
      invariant(typeof rule.name === "string" && rule.name.trim(), `${at} needs a name`);
      invariant(rule.minSha === undefined || (Number.isInteger(rule.minSha) && rule.minSha >= 7 && rule.minSha <= 40), `${at} minSha must be an integer from 7 to 40`);
      return { pattern: checkedPattern(rule.pattern, `${at} pattern`), name: rule.name.trim(), ...(rule.minSha === undefined ? {} : { minSha: rule.minSha }) };
    });
  }
  if (commentReviews !== undefined) {
    invariant(Array.isArray(commentReviews), `${label} commentReviews must be a list`);
    gate.commentReviews = commentReviews.map((rule, i) => {
      const at = `${label} commentReviews[${i}]`;
      invariant(rule && typeof rule === "object" && !Array.isArray(rule), `${at} must be an object`);
      const [author] = reviewerLogins([rule.author], `${at} author`);
      const head = checkedPattern(rule.head, `${at} head`);
      invariant(new RegExp(`${head}|`).exec("")!.length > 1, `${at} head needs a group that captures the reviewed commit`);
      return { author: author!, head, pass: checkedPattern(rule.pass, `${at} pass`) };
    });
  }
  if (blockingSeverity !== undefined) gate.blockingSeverity = strings(blockingSeverity, `${label} blockingSeverity`)
    .map((pattern, i) => checkedPattern(pattern, `${label} blockingSeverity[${i}]`));
  return gate;
}

function path(value: unknown, label: string, home: string) {
  invariant(typeof value === "string" && value.trim(), `${label} must be a path`);
  const full = expandPathFrom(value, home);
  invariant(isAbsolute(full), `${label} must be absolute or start with $HOME, got ${value}`);
  return full;
}

export function parseOrchestrate(block: unknown, home: string): OrchestrateConfig {
  invariant(block !== null && typeof block === "object" && !Array.isArray(block), "fleet-repos.json orchestrate must be an object");
  const { pollIntervalSec, digestAt, repos, judgeModel } = block as Record<string, unknown>;
  if (judgeModel !== undefined) inferenceLevel(judgeModel, "orchestrate judgeModel");
  invariant(typeof pollIntervalSec === "number" && Number.isInteger(pollIntervalSec) && pollIntervalSec >= 60 && pollIntervalSec <= 300,
    `orchestrate pollIntervalSec must be a whole number 60..300, got ${String(pollIntervalSec)}`);
  invariant(typeof digestAt === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(digestAt), `orchestrate digestAt must be HH:MM, got ${String(digestAt)}`);
  invariant(Array.isArray(repos) && repos.length, "orchestrate repos must be a non-empty list");
  const seen = new Set<string>();
  return {
    pollIntervalSec, digestAt,
    ...(typeof judgeModel === "string" && { judgeModel }),
    repos: repos.map((entry: Record<string, unknown>, i) => {
      const at = `orchestrate repos[${i}]`;
      invariant(entry !== null && typeof entry === "object", `${at} must be an object`);
      invariant(typeof entry.repo === "string" && SLUG.test(entry.repo), `${at} repo must be owner/name`);
      invariant(!seen.has(entry.repo.toLowerCase()), `${at} lists ${entry.repo} twice`);
      seen.add(entry.repo.toLowerCase());
      const priority = strings(entry.priority ?? [], `${at} priority`).map(p => {
        if (p.startsWith("label:")) {
          invariant(p.slice(6).trim(), `${at} priority needs a label name`);
          return p;
        }
        invariant(!p.startsWith("/") && !p.split("/").includes(".."), `${at} priority needs repo-relative paths`);
        return p.replace(/\/+$/, "");
      });
      invariant(entry.batching === undefined || typeof entry.batching === "boolean", `${at} batching must be boolean`);
      invariant(entry.stalledHours === undefined || (typeof entry.stalledHours === "number" && Number.isFinite(entry.stalledHours) && entry.stalledHours > 0),
        `${at} stalledHours must be a positive number`);
      const slots = strings(entry.slots === undefined ? [] : entry.slots, `${at} slots`);
      invariant(slots.every(name => SLOT_NAME.test(name)), `${at} slots must be lowercase slot names`);
      return {
        repo: entry.repo,
        ...(entry.advisor !== undefined && { advisor: advisorCommands(entry.advisor, `${at} advisor`) }),
        ...(entry.advisorTimeoutMs !== undefined && { advisorTimeoutMs: advisorTimeoutMs(entry.advisorTimeoutMs, `${at} advisorTimeoutMs`) }),
        ...(entry.memorySearch !== undefined && { memorySearch: command(entry.memorySearch, `${at} memorySearch`) }),
        ...(entry.secondLook !== undefined && { secondLook: secondLook(entry.secondLook, `${at} secondLook`) }),
        ...(entry.buildLanes !== undefined && { buildLanes: buildLanes(entry.buildLanes, `${at} buildLanes`) }),
        ...(entry.retriage !== undefined && { retriage: retriage(entry.retriage, `${at} retriage`) }),
        ...(entry.mergeGate !== undefined && { mergeGate: mergeGate(entry.mergeGate, `${at} mergeGate`) }),
        ...(entry.dependencyPrs !== undefined && { dependencyPrs: dependencyPrs(entry.dependencyPrs, `${at} dependencyPrs`) }),
        ...(entry.feedback !== undefined && { feedback: feedback(entry.feedback, `${at} feedback`) }),
        ...(entry.areas !== undefined && { areas: areas(entry.areas, `${at} areas`) }),
        ...(entry.proof !== undefined && { proof: checkedProof(entry.proof) }),
        clone: path(entry.clone, `${at} clone`, home),
        priority,
        ...(entry.batching !== undefined && { batching: entry.batching }),
        ...(entry.stalledHours !== undefined && { stalledHours: entry.stalledHours }),
        hold: strings(entry.hold ?? [], `${at} hold`),
        slots,
        ...(entry.rulesFile !== undefined && { rulesFile: path(entry.rulesFile, `${at} rulesFile`, home) }),
        ...(entry.offLimits !== undefined && { offLimits: strings(entry.offLimits, `${at} offLimits`).map(p => p.replace(/\/+$/, "")) }),
        ...(entry.macOnly !== undefined && { macOnly: macOnly(entry.macOnly, entry.offLimits, `${at} macOnly`) }),
        ...(entry.macTests !== undefined && { macTests: macTests(entry.macTests, `${at} macTests`) }),
        ...(entry.macLabels !== undefined && { macLabels: strings(entry.macLabels, `${at} macLabels`) }),
        ...(entry.contextOnly !== undefined && { contextOnly: strings(entry.contextOnly, `${at} contextOnly`).map(p => p.replace(/\/+$/, "")) }),
      };
    }),
  };
}

export function loadOrchestrate(file = reposFile(), env: NodeJS.ProcessEnv = process.env): OrchestrateConfig {
  invariant(existsSync(file), `no repos file at ${file}`);
  const json: { orchestrate?: unknown } = JSON.parse(readFileSync(file, "utf8"));
  invariant(json.orchestrate !== undefined, `${file} has no orchestrate block`);
  return parseOrchestrate(json.orchestrate, env.HOME ?? homedir());
}
