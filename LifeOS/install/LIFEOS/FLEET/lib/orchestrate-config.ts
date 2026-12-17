/** Coordinator-only orchestration settings in fleet-repos.json. See ORCHESTRATOR.md for the migration guide. */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { invariant } from "../../TOOLS/Invariant";
import { expandPathFrom } from "../../TOOLS/Paths";
import { checkedProof, type ProofConfig } from "./close-proof";
import { reposFile } from "./repo";

type DependencyPrs = { branchPrefixes: string[]; authors?: string[] };
export type MergeGate = {
  maxRounds?: number;
  requestReview?: { comment?: string; reviewers?: string[] };
  queueDepth?: number;
  deltaReview?: { lane: string; name: string };
  reviewers?: string[];
  exactHead?: boolean;
  verdicts?: { pattern: string; name: string; minSha?: number }[];
  blockingSeverity?: string[];
};
export type RepoOrchestration = { repo: string; proof?: ProofConfig; clone: string; priority: string[]; hold: string[]; slots: string[]; rulesFile?: string; offLimits?: string[]; contextOnly?: string[]; dependencyPrs?: DependencyPrs; mergeGate?: MergeGate };
export type OrchestrateConfig = { pollIntervalSec: number; digestAt: string; repos: RepoOrchestration[]; judgeModel?: string };

const SLUG = /^[A-Za-z0-9][A-Za-z0-9-]*\/[\w.][\w.-]*$/;
export const SLOT_NAME = /^[a-z0-9][a-z0-9:._-]*$/;

function strings(value: unknown, label: string): string[] {
  invariant(Array.isArray(value) && value.every(v => typeof v === "string" && v.trim()), `${label} must be a list of names`);
  return value as string[];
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

function mergeGate(value: unknown, label: string): MergeGate {
  invariant(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object`);
  const { reviewers, exactHead, verdicts, blockingSeverity, maxRounds, requestReview, queueDepth, deltaReview } = value as Record<string, unknown>;
  const gate: MergeGate = {};
  if (maxRounds !== undefined) {
    invariant(typeof maxRounds === "number" && Number.isSafeInteger(maxRounds) && maxRounds >= 0, `${label} maxRounds must be a nonnegative integer`);
    gate.maxRounds = maxRounds;
  }
  if (requestReview !== undefined) {
    const at = `${label} requestReview`;
    invariant(requestReview && typeof requestReview === "object" && !Array.isArray(requestReview), `${at} must be an object`);
    const { comment, reviewers } = requestReview as Record<string, unknown>;
    invariant(comment !== undefined || reviewers !== undefined, `${at} needs a comment or reviewers`);
    gate.requestReview = {};
    if (comment !== undefined) {
      invariant(typeof comment === "string" && comment.trim() && !comment.includes("\0"), `${at} needs a nonempty comment`);
      gate.requestReview.comment = comment.trim();
    }
    if (reviewers !== undefined) gate.requestReview.reviewers = reviewerLogins(reviewers, `${at} reviewers`);
  }
  if (queueDepth !== undefined) {
    invariant(typeof queueDepth === "number" && Number.isSafeInteger(queueDepth) && queueDepth > 0, `${label} queueDepth must be a positive integer`);
    gate.queueDepth = queueDepth;
  }
  if (deltaReview !== undefined) {
    invariant(deltaReview && typeof deltaReview === "object" && !Array.isArray(deltaReview), `${label} deltaReview must be an object`);
    const { lane, name } = deltaReview as Record<string, unknown>;
    invariant(typeof lane === "string" && /^[a-z0-9][a-z0-9_-]*$/.test(lane), `${label} deltaReview needs a lane`);
    invariant(typeof name === "string" && name.trim() && !/[\r\n\0]/.test(name), `${label} deltaReview needs a single-line name`);
    gate.deltaReview = { lane, name: name.trim() };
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
  invariant(judgeModel === undefined || (typeof judgeModel === "string" && ["low", "medium", "high", "max"].includes(judgeModel)), "orchestrate judgeModel must be an inference level (low, medium, high, max)");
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
      const priority = strings(entry.priority ?? [], `${at} priority`).map(p => p.replace(/\/+$/, ""));
      invariant(priority.every(p => !p.startsWith("/") && !p.split("/").includes("..")), `${at} priority holds repo-relative prefixes`);
      const slots = strings(entry.slots === undefined ? [] : entry.slots, `${at} slots`);
      invariant(slots.every(name => SLOT_NAME.test(name)), `${at} slots must be lowercase slot names`);
      return {
        repo: entry.repo,
        ...(entry.mergeGate !== undefined && { mergeGate: mergeGate(entry.mergeGate, `${at} mergeGate`) }),
        ...(entry.dependencyPrs !== undefined && { dependencyPrs: dependencyPrs(entry.dependencyPrs, `${at} dependencyPrs`) }),
        ...(entry.proof !== undefined && { proof: checkedProof(entry.proof) }),
        clone: path(entry.clone, `${at} clone`, home),
        priority,
        hold: strings(entry.hold ?? [], `${at} hold`),
        slots,
        ...(entry.rulesFile !== undefined && { rulesFile: path(entry.rulesFile, `${at} rulesFile`, home) }),
        ...(entry.offLimits !== undefined && { offLimits: strings(entry.offLimits, `${at} offLimits`).map(p => p.replace(/\/+$/, "")) }),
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
