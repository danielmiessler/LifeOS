import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { promisify } from "node:util";
import { escalationQuestion, type Git, mergeWith, MONITOR_PR, prHeadIn, questionId } from "./gates";
import { currentPrUrl, Ledger, ledgerFile, type Unit } from "./ledger";
import { openPrsVia } from "./open-prs";
import * as policy from "./policy";
import { evidenceFor, qualityProblems } from "./pr-evidence";
import { heldForPrincipal, recordRefusal, standingRefusal, unitOf } from "./refusal";
import { loadOrchestrate, reviewerLogins } from "./orchestrate-config";
import { reposFile } from "./repo";
import { closeRun, policyId, readDeploy, walkCurrent } from "./close-proof";
import { readyToClose, verificationReport } from "./verify";
import { attribute } from "../../TOOLS/AgentComment";
import { writeFileNoFollow } from "../../TOOLS/lib/NoFollowWrite";

/** `unit`: the ledger unit (owner/name#N) the action is for; its parks hold the action, and a denial parks it. */
export type Operation = (
  | { action: "push"; repo: string; worktree: string; branch: string; repair?: { prUrl: string; head: string; base: string };
      /** The off-limits files the push carries and the hash of their diff, so a permit covers only that change. */
      offLimits?: { files: string[]; change: string } }
  | { action: "open-pr"; repo: string; worktree: string; branch: string; base: string; title: string; body: string }
  | { action: "answer-review"; prUrl: string; threadId: string; body: string; reaction?: Reaction; expectedHead?: string }
  | { action: "request-review"; prUrl: string; reviewers: string[]; expectedHead?: string }
  | { action: "merge"; prUrl: string; expectedHead?: string; queueDepth?: number; dequeue?: boolean }
  | { action: "rerun"; prUrl: string; runId: string; expectedHead: string }
  | { action: "comment"; issueUrl: string; body: string; expectedHead?: string }
  | { action: "open-issue"; repo: string; title: string; body: string; threadId?: string }
  | { action: "close"; issueUrl: string; runId: string }
) & { unit?: string };

/** The thumbs a Codex review gets once its thread is answered: up when its finding held, down when it did not. */
export type Reaction = "THUMBS_UP" | "THUMBS_DOWN";
/** Both the live loop and the final mutation use the same coordinator-owned repo settings. */
const reviewDefaults = { minReviews: 2, codexLoginPattern: /^chatgpt-codex-connector(?:\[bot\])?$/i.source };
function repoSettings(repo: string) {
  const path = reposFile();
  const config: { orchestrate?: { repos?: ({ repo: string; batching?: boolean } & Partial<typeof reviewDefaults>)[] } } =
    existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  return config.orchestrate?.repos?.find(r => r.repo.toLowerCase() === repo.toLowerCase());
}
export function reviewSettings(repo: string) {
  const { minReviews, codexLoginPattern } = { ...reviewDefaults, ...repoSettings(repo) };
  if (!Number.isSafeInteger(minReviews) || minReviews < 0) throw new Error("minReviews must be a nonnegative integer");
  if (typeof codexLoginPattern !== "string" || !codexLoginPattern.trim()) throw new Error("Expected a codexLoginPattern");
  return { minReviews, codexLogin: new RegExp(codexLoginPattern, "i") };
}

/** An action the ledger holds refused: nothing performs it until a yes is recorded. */
export type Refused = { allow: false; reason: "refused"; fingerprint: string; key: string; why: string };
/** No passing quality result for this exact repo, base and head: the PR is not opened. */
export type Unchecked = { allow: false; reason: "quality"; why: string; reverify?: boolean; regate?: boolean };
/** The unit this action is for waits for the principal: nothing moves its work on until the park is lifted. */
export type Parked = { allow: false; reason: "parked"; key: string; why: string };
/** An open PR touches the files this PR would: it is not opened beside it. */
export type Overlapping = { allow: false; reason: "overlap"; why: string };
type MergeHold = { allow: false; reason: "queue-full" | "bypass"; why: string };
/** The pushed branch on GitHub, read back with `git ls-remote`, is not at the head Fleet pushed: nothing acts on it. */
export type Unverified = { allow: false; reason: "unverified"; branch: string; head: string; remote: string | null; why: string };
export type ActResult = (policy.GateResult | Refused | Unchecked | Parked | Overlapping | MergeHold | Unverified) & { output?: string };

/** Ends an operation under its lock without performing it, carrying the result `act` returns. */
class Stop extends Error {
  constructor(readonly result: Refused | Unchecked | Parked | Overlapping | MergeHold | Unverified | { allow: true; output: string }) {
    super(result.allow ? result.output : result.why);
  }
}

export type Runner = (file: "git" | "gh", args: string[], cwd?: string) => Promise<string>;
const exec = promisify(execFile);
const run: Runner = async (file, args, cwd) => (await exec(file, args, { cwd })).stdout;

function repoName(value: string) {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]*\/[\w.][\w.-]*$/.test(value) || /\/\.{1,2}$/.test(value)) {
    throw new Error("Invalid GitHub repository");
  }
  return value;
}

function branchName(value: string) {
  if (typeof value !== "string" || !/^[\w][\w./-]*$/.test(value) || value === "HEAD" ||
      value.includes("..") || value.split("/").some(s => !s || s.startsWith(".") || s.endsWith(".") || s.endsWith(".lock"))) {
    throw new Error("Invalid branch");
  }
}

function sha(value: string) {
  const hash = value.trim();
  if (!/^[a-f0-9]{40}$/.test(hash)) throw new Error("Invalid head SHA");
  return hash;
}

function pullRequest(url: string) {
  const match = typeof url === "string" && /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)\/?$/.exec(url);
  if (!match) throw new Error("Invalid GitHub PR URL");
  return { repo: repoName(match[1]), number: match[2] };
}

function issue(url: string) {
  const match = typeof url === "string" && /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:issues|pull)\/([1-9]\d*)\/?$/.exec(url);
  if (!match) throw new Error("Invalid GitHub issue URL");
  return { repo: repoName(match[1]), number: match[2] };
}

// ls-remote expands insteadOf, but push also honors pushInsteadOf. Refuse matching
// prefixes rather than asking Git about a different destination such as origin.
async function checkPushUrl(git: (...args: string[]) => Promise<string>, url: string) {
  const resolved = await git("ls-remote", "--get-url", url);
  if (resolved.replace(/\n$/, "") !== url) throw new Error("Git remaps the policy push URL");
  let rules: string;
  try {
    rules = await git("config", "--null", "--get-regexp", "^url\\..*\\.pushinsteadof$");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === 1) return; // no matching keys
    throw error;
  }
  for (const rule of rules.split("\0")) {
    if (rule && url.startsWith(rule.slice(rule.indexOf("\n") + 1))) throw new Error("Git remaps the policy push URL");
  }
}

/** The commit `branch` points at on GitHub, read with `git ls-remote`, or null when GitHub has no such branch. */
export async function remoteHead(runner: Runner, repo: string, branch: string, cwd: string): Promise<string | null> {
  branchName(branch);
  const ref = `refs/heads/${branch}`;
  const listed = await runner("git", ["ls-remote", "--", `https://github.com/${repoName(repo)}.git`, ref], cwd);
  for (const line of listed.split("\n")) {
    const [oid, name] = line.trim().split("\t");
    if (name === ref && oid) return sha(oid);
  }
  return null;
}

function content(...values: string[]) {
  if (values.some(v => typeof v !== "string" || v.includes("\0"))) throw new Error("Invalid message");
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(values)).digest("hex");
}

const threadQuery = `query($id:ID!) {
  node(id:$id) { ... on PullRequestReviewThread { isResolved pullRequest { url headRefOid state } comments(last:100) { nodes { body } } } }
}`;
const replyMutation = `mutation($id:ID!, $body:String!) {
  addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id, body:$body}) { comment { url } }
}`;
const resolveMutation = `mutation($id:ID!) {
  resolveReviewThread(input:{threadId:$id}) { thread { isResolved } }
}`;
const firstCommentQuery = `query($id:ID!) {
  node(id:$id) { ... on PullRequestReviewThread { comments(first:1) { nodes { id author { login } } } } }
}`;
const reactionMutation = `mutation($id:ID!, $content:ReactionContent!) {
  addReaction(input:{subjectId:$id, content:$content}) { reaction { content } }
}`;
const mergeQueueQuery = `query($owner:String!, $name:String!, $branch:String!) {
  repository(owner:$owner, name:$name) { mergeQueue(branch:$branch) { id } }
}`;
const queuedPrsQuery = `query($owner:String!, $name:String!, $endCursor:String) {
  repository(owner:$owner, name:$name) {
    pullRequests(states:OPEN, first:100, after:$endCursor) {
      nodes { isInMergeQueue }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;
const queueEntryQuery = `query($owner:String!, $name:String!, $number:Int!) {
  repository(owner:$owner, name:$name) { pullRequest(number:$number) { isInMergeQueue mergeQueueEntry { state } } }
}`;
const dequeueMutation = `mutation($id:ID!) {
  dequeuePullRequest(input:{id:$id}) { mergeQueueEntry { state } }
}`;

export async function queueMembership(prUrl: string, runner: Runner) {
  const { repo, number } = pullRequest(prUrl);
  const [owner, name] = repo.split("/");
  const queued = await runner("gh", ["api", "--hostname", "github.com", "graphql", "-f", `query=${queueEntryQuery}`,
    "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`, "--jq", ".data.repository.pullRequest.isInMergeQueue"]);
  return queued.trim() === "true" ? true : queued.trim() === "false" ? false : undefined;
}

/**
 * ISC-83: an identity that can bypass a ruleset is only warned about. What stops is a merge that would use the bypass:
 * GitHub reports mergeable_state "blocked" even to a bypass actor while the ruleset's own requirements are unmet.
 */
const bypassWarned = new Set<string>();

async function checkMergeIdentity(repo: string, api: (...args: string[]) => Promise<string>, endpoint: string) {
  const warn = (why: string) => bypassWarned.has(`${repo}\0${why}`) ? undefined : bypassWarned.add(`${repo}\0${why}`) && console.error(`warning: ${repo}: ${why}; Fleet merges only when GitHub reports the PR mergeable without a bypass`);
  try {
    const pages = JSON.parse(await api(`repos/${repo}/rulesets`, "--paginate", "--slurp"));
    if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw new Error("unreadable");
    for (const listed of pages.flat()) {
      if (listed?.enforcement === "disabled" || listed?.enforcement === "evaluate") continue;
      // GitHub returns current_user_can_bypass on a single ruleset's endpoint, not on the list.
      const rule = listed?.current_user_can_bypass === undefined && Number.isSafeInteger(listed?.id)
        ? JSON.parse(await api(`repos/${repo}/rulesets/${listed.id}`)) : listed;
      const verdict = rule?.current_user_can_bypass;
      if (verdict === "never") continue;
      const label = Number.isSafeInteger(rule?.id) ? `ruleset ${rule.id}` : "a repository ruleset";
      warn(typeof verdict === "string" && verdict ? `the merging identity can bypass ${label} (${verdict})` : `cannot read whether the merging identity can bypass ${label}`);
    }
  } catch {
    warn("cannot read the repository rulesets");
  }
  const state = (await api(endpoint, "--jq", ".mergeable_state")).trim();
  if (state === "blocked") throw new Stop({ allow: false, reason: "bypass", why: "merging now would use the ruleset bypass: GitHub reports the PR blocked" });
  if (!["clean", "unstable", "has_hooks"].includes(state))
    throw new Stop({ allow: false, reason: "quality", why: `waiting for GitHub to report the PR mergeable (mergeable_state ${state || "absent"})` });
}

export async function act(operation: Operation, runner: Runner = run, reserve?: () => Promise<void>): Promise<ActResult> {
  const op = { ...operation };
  if (op.action === "request-review") op.reviewers = reviewerLogins(op.reviewers);
  // Fleet posts under the principal's own GitHub account, so every text it publishes carries the agent header.
  if ("body" in op && typeof op.body === "string" && op.body.trim()) op.body = attribute(op.body);
  const { action } = op;
  const policyPath = policy.policyFile();
  const asksPath = policy.asksFile();
  const api = (...args: string[]) => runner("gh", ["api", "--hostname", "github.com", ...args]);
  const refused = async (): Promise<Refused | null> => {
    // A classifier can refuse the original request before the publication header is added.
    const refusal = await standingRefusal(op) ?? ("body" in op && "body" in operation && op.body !== operation.body
      ? await standingRefusal(operation) : null);
    return refusal && { allow: false, reason: "refused", fingerprint: refusal.fingerprint, key: refusal.key, why: refusal.reason };
  };
  const ledgerPath = ledgerFile();
  const readUnits = () => existsSync(ledgerPath) ? new Ledger(ledgerPath).peek() : [];
  const ownUnit = (units = readUnits()): Unit | undefined => {
    const unit = unitOf(op, units);
    if (op.unit && !unit) throw new Error(`${op.unit} is not a unit in the ledger`);
    return unit;
  };
  // A comment is how a parked unit asks and quotes the principal, so only the work-moving actions wait on a park.
  const parked = (): Parked | null => {
    if (action === "comment") return null;
    const units = readUnits();
    let unit = ownUnit(units);
    if (unit?.members) {
      for (const member of units) {
        if (member.state !== "batched" || member.batch?.leader !== unit.key) continue;
        const why = heldForPrincipal(member);
        if (why) return { allow: false, reason: "parked", key: member.key, why };
      }
    }
    if (unit?.triage.verdict === "verify" && (action === "push" || action === "open-pr")) {
      return { allow: false, reason: "parked", key: unit.key, why: "verification is read-only" };
    }
    // The monitor question must let the live loop recheck bypass under the merge lock.
    const stall = unit?.prStall;
    if (unit && stall?.holdKey === "bypass" && stall.escalation && reserve && op.action === "merge" &&
        !op.dequeue && op.expectedHead === stall.head && currentPrUrl(unit) === op.prUrl) {
      const ref = questionId(escalationQuestion(stall.escalation, [MONITOR_PR]));
      unit = { ...unit, parked: unit.parked?.filter(p => p.kind !== "question" || p.ref !== ref) };
    }
    // A close question can only be settled by its own policy approval, checked again before the write.
    const why = unit && heldForPrincipal(action === "close" ? { ...unit, parked: unit.parked?.filter(p => p.policy !== "close") } : unit);
    return why ? { allow: false, reason: "parked", key: unit!.key, why } : null;
  };
  const early = await refused() ?? parked();
  if (early) return early;
  async function perform(repo: string, subject: string | (() => Promise<string>), execute: (approvalId?: string) => Promise<string>): Promise<ActResult> {
    let output: string | undefined;
    try {
      // An open-pr pushes the head, so it is gated by the stricter of the push and open-pr settings: push: ask, open-pr: auto still asks.
      const rank = { off: 0, ask: 1, auto: 2 } as const;
      const loaded = policy.loadPolicy(policyPath);
      const gated = action === "open-pr" && rank[policy.modeFor(loaded, repo, "push")] < rank[policy.modeFor(loaded, repo, "open-pr")] ? "push" : action;
      const result = await policy.gate({ policyPath, asksPath, repo, action: gated, subject: async () => {
        // Again under the repo's execution lock, before anything is read or written: a refusal or park recorded while
        // this call waited still stops it, and so does a refusal of any side effect (an open-pr pushes).
        const now = await refused() ?? parked();
        if (now) throw new Stop(now);
        return typeof subject === "string" ? subject : subject();
      } }, async approvalId => {
        // Every merge, an approved ask included, stops short of using a ruleset bypass.
        if (op.action === "merge" && !op.dequeue) await checkMergeIdentity(repo, api, `repos/${repo}/pulls/${pullRequest(op.prUrl).number}`);
        // Reserve one-shot requests under the execution lock, only after policy and head checks pass.
        if (reserve) await reserve();
        output = (await execute(approvalId)).trim();
      });
      // The principal's no at the TTY is a refusal like any other: the unit parks and the action is held for everyone.
      const unit = !result.allow && result.reason === "ask" && result.ask.state === "denied" ? ownUnit() : undefined;
      if (unit) {
        const why = `permission: the principal denied policy ask ${result.ask.id}`;
        const denied: Operation = gated === "push" && op.action === "open-pr"
          ? { action: "push", repo: op.repo, branch: op.branch, worktree: op.worktree } : op;
        return { allow: false, reason: "refused", fingerprint: await recordRefusal(new Ledger(ledgerPath), unit.key, denied, why), key: unit.key, why };
      }
      return output ? { ...result, output } : result;
    } catch (error) {
      if (error instanceof Stop) return error.result;
      throw error;
    }
  }

  if (action === "push" || action === "open-pr") {
    const { worktree, branch } = op;
    branchName(branch);
    if (!worktree || typeof worktree !== "string") throw new Error("Worktree required");
    if (op.action === "open-pr") branchName(op.base);
    const repo = repoName(op.repo);
    // Opening a PR publishes the head, so push: off also stops open-pr before anything leaves.
    if (op.action === "open-pr" && policy.modeFor(policy.loadPolicy(policyPath), repo, "push") === "off") return { allow: false, reason: "off" };
    const url = `https://github.com/${repo}.git`;
    const git = (...args: string[]) => runner("git", args, worktree);
    let head: string;
    let body = op.action === "open-pr" ? op.body : "";
    const exits: Git = async (args) => {
      try { return { code: 0, stdout: await git(...args) }; } catch (error) {
        const { code, stdout } = error as { code?: unknown; stdout?: unknown };
        return { code: typeof code === "number" ? code : 128, stdout: typeof stdout === "string" ? stdout : "" };
      }
    };
    const mergesAt = async (pr: { number: number; headSha: string }, files: Set<string>) => {
      const prHead = await prHeadIn(exits, worktree, pr, runner);
      return prHead ? mergeWith(exits, worktree, head, prHead, files) : "unchecked";
    };
    const subject = async () => {
      head = sha(await git("rev-parse", "HEAD"));
      // Only an active, single-commit repair may advance a Fleet branch named for an earlier head.
      const repair = op.action === "push" && op.repair;
      if (repair) {
        const unit = ownUnit(), reserved = unit?.attempts.at(-1)?.prRepair;
        const pr = pullRequest(repair.prUrl);
        if (unit?.state !== "dispatched" || reserved?.prUrl !== repair.prUrl || reserved.branch !== branch ||
            reserved.head !== repair.head || pr.repo.toLowerCase() !== repo.toLowerCase() ||
            sha(await git("rev-parse", head + "^")) !== repair.head) throw new Error("Not the reserved PR repair");
        const current = JSON.parse(await api(`repos/${repo}/pulls/${pr.number}`));
        if (current.state !== "open" || current.head.repo?.full_name.toLowerCase() !== repo.toLowerCase() ||
            current.head.ref !== branch || current.head.sha !== repair.head || current.base.ref !== repair.base)
          throw new Error("PR changed before repair push");
      } else if (op.action === "open-pr" || branch.startsWith("fleet/")) {
        const suffix = /^fleet\/\w[\w.-]*-([a-f0-9]{12})$/.exec(branch)?.[1];
        if (suffix !== head.slice(0, 12)) throw new Error("Expected Fleet head fleet/<unit>-<sha12> for this commit");
      }
      const ref = `${branch}@${head}`;
      if (op.action === "push" && !repair) return ref;
      const base = op.action === "open-pr" ? op.base : op.repair!.base;
      branchName(base);
      const evidence = evidenceFor(repo, base, head);
      if (!evidence) throw new Stop({ allow: false, reason: "quality", why: `no quality result for ${repo} ${base}..${head}; run fleet quality <run-dir> --checkout <dir> --base ${base}` });
      const problems = qualityProblems(evidence.quality);
      if (problems.length) throw new Stop({ allow: false, reason: "quality", why: problems.join("; ") });
      const tip = sha(await api(`repos/${repo}/git/ref/heads/${base}`, "--jq", ".object.sha"));
      if (tip !== evidence.base_sha) throw new Stop({ allow: false, reason: "quality", regate: true, why: `${base} on GitHub is at ${tip.slice(0, 12)}, but the quality result judged ${head.slice(0, 12)} against ${evidence.base_sha.slice(0, 12)}; fetch ${base} and run fleet quality again` });
      if (op.action === "push") return `${ref} repair ${op.repair!.prUrl}@${op.repair!.head}`;
      // The build may have touched files outside its original reservation.
      const mine = new Set(evidence.files);
      const units = readUnits();
      const unit = ownUnit(units);
      const batching = unit?.triage.batchable && repoSettings(repo)?.batching === true;
      const batchable = new Set(batching ? units.filter(u => u.triage.batchable).map(currentPrUrl) : []);
      const beside = [];
      for (const pr of await openPrsVia(runner)({ repo })) {
        if (pr.headRef === branch) continue;
        if (pr.unreadable) throw new Stop({ allow: false, reason: "overlap", why: `cannot verify changed files for ${pr.url}` });
        if (!pr.files.some(f => mine.has(f))) continue;
        if (batchable.has(pr.url) || (pr.headRef !== op.base && await mergesAt(pr, mine) !== "clean")) beside.push(pr);
      }
      if (beside.length) throw new Stop({ allow: false, reason: "overlap", why: `open ${beside.map((pr) => `${pr.url} (${pr.files.filter((f) => mine.has(f)).join(", ")})`).join("; ")} touches the same files; it waits until that merges or the unit is stacked on it` });
      let description = op.body.trimEnd();
      const members = unit?.members;
      if (members) {
        const refs = "Refs " + members.map(({ key }) => key.slice(key.indexOf("#"))).join(", ");
        description = /^Refs #\d+$/m.test(description)
          ? description.replace(/^Refs #\d+$/m, refs)
          : `${description}\n\n${refs}`;
      }
      body = `${description}\n\n${evidence.quality.pr_body}`;
      return `push ${ref} -> ${op.base} ${content(op.title, body)}`;
    };
    return perform(repo, subject, async () => {
      // Re-read under the repo lock: push may have been turned off while this open-pr waited.
      if (op.action === "open-pr" && policy.modeFor(policy.loadPolicy(policyPath), repo, "push") === "off") throw new Error("push is off for this repo");
      // Pin both ends. Neither a changed HEAD nor a separate origin.pushurl may redirect this push.
      await checkPushUrl(git, url);
      const pushed = await git("-c", "push.recurseSubmodules=no", "push", "--no-recurse-submodules", "--no-follow-tags", "--",
        url, `${head}:refs/heads/${branch}`);
      const remote = await remoteHead(runner, repo, branch, worktree);
      if (remote !== head) throw new Stop({ allow: false, reason: "unverified", branch, head, remote,
        why: `${branch} on GitHub is at ${remote?.slice(0, 12) ?? "no commit"} after pushing ${head.slice(0, 12)}` });
      if (op.action === "push") return pushed;
      // PR creation takes a branch, so check its tip before creation and verify the returned PR too.
      const tip = await api(`repos/${repo}/git/ref/heads/${branch}`, "--jq", ".object.sha");
      if (sha(tip) !== head) throw new Error("Remote branch differs from local HEAD");
      const created = (await runner("gh", ["pr", "create", "--repo", `github.com/${repo}`, "--head", branch,
        "--base", op.base, "--title", op.title, "--body", body], worktree)).trim();
      const pr = pullRequest(created);
      if (pr.repo.toLowerCase() !== repo.toLowerCase()) throw new Error("PR created in a different repository");
      const actual = await api(`repos/${repo}/pulls/${pr.number}`, "--jq", ".head.sha");
      if (sha(actual) !== head) throw new Error(`PR created with a different head: ${created}`);
      return created;
    });
  }

  if (op.action === "close") {
    const { repo, number } = issue(op.issueUrl);
    if (!op.issueUrl.replace(/\/$/, "").endsWith(`/issues/${number}`)) throw new Error("Close requires an issue URL");
    const key = `${repo}#${number}`;
    const recorded = () => {
      const unit = ownUnit();
      if (!unit || unit.key.toLowerCase() !== key.toLowerCase() || unit.triage.verdict !== "verify" ||
          closeRun(unit) !== op.runId || !readyToClose(unit)) {
        throw new Stop({ allow: false, reason: "quality", why: `no recorded verification pass for ${key} on ${op.runId}` });
      }
      let cfg;
      try { cfg = loadOrchestrate().repos.find(r => r.repo.toLowerCase() === repo.toLowerCase()); }
      catch { throw new Stop({ allow: false, reason: "quality", why: "Cannot read current proof settings" }); }
      if (!cfg?.proof || unit.triage.evidence!.verifyPlan!.close!.policyId !== policyId(cfg.proof))
        throw new Stop({ allow: false, reason: "quality", why: "Proof settings missing or changed" });
      return { unit, clone: cfg.clone };
    };
    const current = async () => {
      const { unit, clone } = recorded(), plan = unit.triage.evidence!.verifyPlan!;
      const main = sha(await api(`repos/${repo}/git/ref/heads/main`, "--jq", ".object.sha"));
      const close = plan.close!;
      if (close.need === "hosted-walk") {
        if (!await walkCurrent(close, { main, clone }, runner, repo))
          throw new Stop({ allow: false, reason: "quality", why: "Merge no longer on main or a fix path changed", reverify: true });
      } else if (main !== plan.sha) {
        throw new Stop({ allow: false, reason: "quality", why: "origin/main moved since verification", reverify: true });
      }
      const deploy = await readDeploy(repo, close, runner, { clone, main }, unit.deploy);
      if (typeof deploy === "string") throw new Stop({ allow: false, reason: "quality", why: deploy });
    };
    return perform(repo, async () => {
      await current();
      return attribute(verificationReport(recorded().unit));
    }, async approvalId => {
      await current();
      const { unit } = recorded();
      const residual = heldForPrincipal({ ...unit, parked: unit.parked?.filter(p => p.policy !== "close" || p.ref !== approvalId) });
      if (residual) throw new Stop({ allow: false, reason: "parked", key, why: residual });
      const state = await api(`repos/${repo}/issues/${number}`, "-X", "PATCH", "-f", "state=closed", "-f", "state_reason=completed", "--jq", ".state");
      if (state.trim() !== "closed") throw new Error("Issue was not closed");
      return state;
    });
  }

  if (op.action === "open-issue") {
    const repo = repoName(op.repo);
    const { title, threadId } = op;
    if (typeof title !== "string" || !title.trim() || /[\r\n]/.test(title) || typeof op.body !== "string" || !op.body.trim())
      throw new Error("Invalid issue title or body");
    if (threadId !== undefined && (typeof threadId !== "string" || !/^[\w-]+$/.test(threadId))) throw new Error("Invalid review thread id");
    const marker = `<!-- fleet-follow-up:${threadId} -->`;
    const body = threadId ? `${op.body}\n\n${marker}` : op.body;
    const receipt = threadId && `${asksPath}.issue-${content(repo.toLowerCase(), threadId)}`;
    const save = { mode: 0o600, durable: true };
    const checked = (url: string) => {
      const parsed = issue(url);
      if (parsed.repo.toLowerCase() !== repo.toLowerCase() || !url.endsWith(`/issues/${parsed.number}`)) throw new Error("Unexpected issue URL");
      return url;
    };
    return perform(repo, async () => {
      // Serialize with the POST. A retry waiting for reply approval must not consume a second issue approval.
      if (receipt && existsSync(receipt)) {
        let url = readFileSync(receipt, "utf8").trim();
        if (url === "pending") {
          // A previous POST may have succeeded even though its acknowledgement never arrived.
          url = (await api(`repos/${repo}/issues?state=all&per_page=100`, "--paginate", "--jq",
            `.[] | select(.pull_request == null and ((.body // "") | endswith("${marker}"))) | .html_url`)).trim();
          if (url) writeFileNoFollow(receipt, checked(url), save);
        }
        if (url) throw new Stop({ allow: true, output: checked(url) });
      }
      return `${threadId ? `thread ${threadId} ` : ""}${title} ${content(title, body)}`;
    }, async () => {
      if (receipt) writeFileNoFollow(receipt, "pending", save);
      const url = checked((await api(`repos/${repo}/issues`, "-f", `title=${title}`, "-f", `body=${body}`, "--jq", ".html_url")).trim());
      if (receipt) writeFileNoFollow(receipt, url, save);
      return url;
    });
  }

  if (op.action === "comment") {
    const { repo, number } = issue(op.issueUrl);
    if (typeof op.body !== "string" || !op.body.trim()) throw new Error("Invalid message");
    const { body } = op;
    return perform(repo, async () => {
      if (op.expectedHead !== undefined && sha(await api(`repos/${repo}/pulls/${number}`, "--jq", ".head.sha")) !== op.expectedHead)
        throw new Stop({ allow: false, reason: "quality", why: "PR head changed before comment" });
      return `#${number}${op.expectedHead ? "@" + op.expectedHead : ""} ${content(body)}`;
    }, () =>
      api(`repos/${repo}/issues/${number}/comments`, "-f", `body=${body}`, "--jq", ".html_url"));
  }

  // There is deliberately no action that edits a PR's title or body: a correction is posted as a comment.
  if (action !== "merge" && action !== "rerun" && action !== "answer-review" && action !== "request-review")
    throw new Error(`Unknown action ${String(action)}: Fleet never edits a PR's title or body; post a correction as a comment`);
  const { repo, number } = pullRequest(op.prUrl);
  if (op.action === "rerun") {
    const { runId } = op;
    if (typeof runId !== "string" || !/^[1-9]\d*$/.test(runId)) throw new Error("Invalid workflow run id");
    const head = sha(op.expectedHead);
    return perform(repo, async () => {
      if (sha(await api(`repos/${repo}/pulls/${number}`, "--jq", ".head.sha")) !== head)
        throw new Stop({ allow: false, reason: "quality", why: "PR head changed, waiting for fresh checks" });
      if (sha(await api(`repos/${repo}/actions/runs/${runId}`, "--jq", ".head_sha")) !== head) throw new Error("Workflow run is not on the PR head");
      return `#${number}@${head} run ${runId}`;
    }, () => api(`repos/${repo}/actions/runs/${runId}/rerun-failed-jobs`, "-X", "POST"));
  }
  if (op.action === "request-review") {
    const endpoint = `repos/${repo}/pulls/${number}`;
    const { reviewers } = op;
    return perform(repo, async () => {
      const head = sha(await api(endpoint, "--jq", ".head.sha"));
      if (op.expectedHead !== undefined && head !== op.expectedHead)
        throw new Stop({ allow: false, reason: "quality", why: "PR head changed before requesting review" });
      return `#${number}@${head} reviewers ${reviewers.join(", ")}`;
    }, () => api(`${endpoint}/requested_reviewers`, "-X", "POST",
      ...reviewers.flatMap(login => ["-f", `reviewers[]=${login}`]), "--jq", ".html_url"));
  }
  if (op.action === "merge") {
    const endpoint = `repos/${repo}/pulls/${number}`;
    const [owner, name] = repo.split("/") as [string, string];
    let head: string, stacked = false;
    const hasQueue = async () => {
      const [base, trunk] = (await api(endpoint, "--jq", ".base.ref, (.stack.base.ref // empty)")).trim().split("\n") as [string, string?];
      branchName(base);
      stacked = trunk !== undefined;
      // Merging a stacked PR also lands every open PR below it, ungated. Only the lowest open one targets the stack's own base.
      if (stacked && base !== trunk) throw new Stop({ allow: false, reason: "quality", why: `stacked on ${base}, which must merge first` });
      const queue = (await api("graphql", "-f", `query=${mergeQueueQuery}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-f", `branch=${base}`,
        "--jq", ".data.repository.mergeQueue.id // empty")).trim();
      // GitHub names no stack for a PR merely based on another PR's branch. A direct merge there reaches that PR, not the trunk.
      if (!queue && !stacked && base !== (await api(endpoint, "--jq", ".base.repo.default_branch")).trim()
        && (await api(`repos/${repo}/branches/${encodeURIComponent(base)}`, "--jq", ".protected")).trim() !== "true") {
        const parents = (await api(`repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${owner}:${base}`)}`, "--paginate", "--jq", '.[] | if .merged_at then "merged" else .state end')).trim().split("\n").filter(Boolean);
        // A long-lived branch also has closed PRs of its own, from each release, but other PRs have landed on it. A branch Fleet made is never one.
        const landed = async () => (await api(`repos/${repo}/pulls?state=closed&base=${encodeURIComponent(base)}`, "--paginate", "--jq", ".[].merged_at // empty")).trim() !== "";
        if (parents.includes("open") || (parents.length && !(parents[0] === "merged" && !base.startsWith("fleet/") && await landed()))) throw new Stop({ allow: false, reason: "quality", why: parents.includes("open") ? `stacked on ${base}, which must merge first`
          : `based on ${base}, whose own PR is closed: retarget it` });
      }
      return queue;
    };
    // gh queues through auto-merge, which GitHub refuses for a stacked PR; this is its one merge call for them.
    const queueStacked = async (endpoint: string, head: string) => {
      const read = ["-H", "X-GitHub-Api-Version: 2026-03-10", "--jq", '[.status, .details.uuid // "", .details.message // ""] | @tsv'];
      let [status, uuid, message] = (await api(`${endpoint}/merge-async`, "-X", "PUT", "-f", `sha=${head}`, "-f", "merge_action=merge_queue",
        "-F", "bypass_rules=false", ...read)).trim().split("\t");
      const id = uuid;
      for (let i = 0; status === "pending" && id && /^[\w-]+$/.test(id) && i < 15; i++) {
        await new Promise(r => setTimeout(r, 2000));
        [status, uuid, message] = (await api(`${endpoint}/merge-async/${id}`, ...read)).trim().split("\t");
      }
      if (status !== "enqueued") throw new Error(`stacked PR was not queued: ${message || status}`);
    };
    let queue: string | undefined;
    return perform(repo, async () => {
      head = sha(await api(endpoint, "--jq", ".head.sha"));
      if (op.expectedHead !== undefined && head !== op.expectedHead)
        throw new Stop({ allow: false, reason: "quality", why: "PR head changed, waiting for fresh checks" });
      if (op.dequeue) return `dequeue #${number}@${head}`;
      const limit = op.queueDepth ?? 8;
      if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid queue depth");
      queue = await hasQueue();
      if (queue) {
        const pages = (await api("graphql", "--paginate", "-f", `query=${queuedPrsQuery}`, "-f", `owner=${owner}`, "-f", `name=${name}`,
          "--jq", "[.data.repository.pullRequests.nodes[] | select(.isInMergeQueue)] | length")).trim().split(/\s+/);
        if (!pages.every(p => /^\d+$/.test(p))) throw new Error("Incomplete merge queue count");
        const depth = pages.reduce((sum, p) => sum + Number(p), 0);
        if (depth >= limit) throw new Stop({ allow: false, reason: "queue-full", why: `waiting for queue room (${depth}/${limit})` });
      }
      return `#${number}@${head}`;
    }, async () => {
      if (op.dequeue) {
        const id = (await api(endpoint, "--jq", ".node_id")).trim();
        await api("graphql", "-f", `query=${dequeueMutation}`, "-f", `id=${id}`);
        if (await queueMembership(op.prUrl, runner) !== false) throw new Error("PR removal from merge queue was not confirmed");
        return "dequeued";
      }
      // A queued base never gets a direct merge: that would skip the queue the ruleset requires.
      queue ??= await hasQueue();
      if (!queue) {
        const merged = await api(`${endpoint}/merge`, "-X", "PUT", "-f", `sha=${head}`, "--jq", ".merged");
        if (merged.trim() !== "true") throw new Error("PR was not merged");
        return "merged";
      }
      // A queued base takes the PR through its queue, pinned to the gated head; --auto or --admin would skip the queue's checks.
      if (stacked) await queueStacked(endpoint, head);
      else await runner("gh", ["pr", "merge", number, "--repo", repo, "--match-head-commit", head]);
      const state = (await api("graphql", "-f", `query=${queueEntryQuery}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`,
        "--jq", ".data.repository.pullRequest.mergeQueueEntry.state // empty")).trim();
      // gh can exit 0 without queueing; only the queue entry read back proves it.
      if (state !== "QUEUED" && state !== "AWAITING_CHECKS") throw new Error(`PR was not queued (merge queue entry ${state || "absent"})`);
      return `queued ${state}`;
    });
  }

  const { threadId, body, reaction } = op;
  if (typeof threadId !== "string" || !/^[\w-]+$/.test(threadId)) throw new Error("Invalid review thread id");
  if (reaction !== undefined && reaction !== "THUMBS_UP" && reaction !== "THUMBS_DOWN") throw new Error("Invalid reaction");
  const target = op.expectedHead ? `#${number}@${sha(op.expectedHead)}` : `#${number}`;
  return perform(repo, `${target} thread ${threadId} ${reaction ? content(body, reaction) : content(body)}`, async () => {
    // The mutation takes only a global node ID, so verify ownership against the gated PR.
    const thread = ["graphql", "-f", `id=${threadId}`];
    const read = () => api(...thread, "-f", `query=${threadQuery}`, "--jq", op.expectedHead ? ".data.node" : ".data.node.pullRequest.url");
    let info = await read(), node = op.expectedHead ? JSON.parse(info) : null;
    // GitHub can show the old head for a few seconds after Fleet's own push.
    for (let i = 0; i < 3 && node?.pullRequest && node.pullRequest.headRefOid !== op.expectedHead; i++) {
      await new Promise(r => setTimeout(r, 1000));
      info = await read();
      node = JSON.parse(info);
    }
    if (op.expectedHead && (node?.pullRequest?.headRefOid !== op.expectedHead || node.pullRequest.state !== "OPEN" || node.isResolved))
      throw new Error("PR or thread changed before reply");
    const url = node ? node.pullRequest.url : info;
    if (url.trim().toLowerCase() !== `https://github.com/${repo}/pull/${number}`.toLowerCase()) {
      throw new Error("Review thread does not belong to this PR");
    }
    let reviewComment: string | undefined;
    if (reaction) {
      const [id, login] = (await api(...thread, "-f", `query=${firstCommentQuery}`, "--jq", ".data.node.comments.nodes[0] | [.id, .author.login] | @tsv")).trim().split("\t");
      if (!id || !login || !reviewSettings(repo).codexLogin.test(login)) throw new Error("A reaction goes only on a Codex review thread");
      reviewComment = id;
    }
    // A reply that landed before its thread failed to resolve is not posted again.
    const landed = node?.comments?.nodes?.some((c: { body?: string }) => c.body?.replaceAll("\r\n", "\n").trim() === body.trim());
    const replied = landed ? "" : await api(...thread, "-f", `query=${replyMutation}`, "-f", `body=${body}`,
      "--jq", ".data.addPullRequestReviewThreadReply.comment.url");
    // An answered thread is resolved, so no addressed thread is left open.
    const resolved = await api(...thread, "-f", `query=${resolveMutation}`, "--jq", ".data.resolveReviewThread.thread.isResolved");
    if (resolved.trim() !== "true") throw new Error("GitHub did not resolve the review thread");
    if (reviewComment) await api("graphql", "-f", `id=${reviewComment}`, "-f", `content=${reaction}`, "-f", `query=${reactionMutation}`, "--jq", ".data.addReaction.reaction.content");
    return replied;
  });
}

function report(result: ActResult, output?: string) {
  if (result.allow) {
    console.log(output || "allowed");
    return 0;
  }
  if (result.reason === "refused") {
    console.log(`refused: ${result.why} (held for the principal on ${result.key}; fingerprint ${result.fingerprint})`);
    return 3;
  }
  if (result.reason === "quality") {
    console.log(`refused: no passing quality result for this head: ${result.why}`);
    return 3;
  }
  if (result.reason === "parked") {
    console.log(`refused: ${result.key} waits for the principal: ${result.why}`);
    return 3;
  }
  if (result.reason === "overlap" || result.reason === "queue-full" || result.reason === "bypass") {
    console.log(`refused: ${result.why}`);
    return 3;
  }
  if (result.reason === "unverified") {
    console.log(`unverified push: ${result.why}`);
    return 3;
  }
  if (result.reason === "off") {
    console.log("refused: action is off");
    return 3;
  }
  const { id, state, action, repo, subject } = result.ask;
  const next = state === "denied" ? `fleet policy reask ${id}`
    : action === "close" ? policy.closeInstructions(id) : `fleet policy decide ${id} yes`;
  console.log(`${state}: ask ${id} (${action} ${repo} ${JSON.stringify(subject)})\n${next}`);
  return 4;
}

const REACTIONS: Record<string, Reaction> = { up: "THUMBS_UP", down: "THUMBS_DOWN" };

/** `argv` without `flag` and its value, and that value; null when the flag is there without one. */
function valued(argv: string[], flag: string): { rest: string[]; value?: string } | null {
  const at = argv.indexOf(flag);
  if (at < 0) return { rest: argv };
  const value = argv[at + 1];
  return value === undefined ? null : { rest: [...argv.slice(0, at), ...argv.slice(at + 2)], value };
}

export async function policyCli(argv: string[]): Promise<number> {
  const withUnit = valued(argv, "--unit");
  if (!withUnit) { console.error("--unit needs the ledger key, owner/name#N"); return 2; }
  const withReact = valued(withUnit.rest, "--react");
  if (!withReact || (withReact.value !== undefined && !REACTIONS[withReact.value])) { console.error("--react takes up or down"); return 2; }
  const unit = withUnit.value, reaction = withReact.value === undefined ? undefined : REACTIONS[withReact.value];
  const args = withReact.rest;
  if (reaction && args[0] !== "answer-review") { console.error("--react goes only with answer-review"); return 2; }
  const [sub, a, b, ...more] = args;
  try {
    if (sub === "show" && args.length <= 2) {
      const p = policy.loadPolicy(policy.policyFile());
      for (const action of policy.actions) {
        console.log(`${action.padEnd(14)} ${policy.modeFor(p, a ?? "", action)}`);
      }
      return 0;
    }
    if (sub === "check" && a && b && more.length) {
      if (b === "close") throw new Error("Close asks require verified evidence through fleet orchestrate run");
      return report(policy.gate({ policyPath: policy.policyFile(), asksPath: policy.asksFile(),
        repo: repoName(a), action: b as policy.Action, subject: more.join(" ") }));
    }
    if (sub === "decide" && a && (b === "yes" || b === "no") && !more.length) {
      const d = policy.decide(policy.asksFile(), a, b === "yes");
      console.log(`${d.id} ${d.state}: ${d.action} ${d.repo} ${JSON.stringify(d.subject)}`);
      return 0;
    }
    if (sub === "reask" && a && args.length === 2) {
      return report({ allow: false, reason: "ask", ask: policy.reask(policy.asksFile(), a) });
    }
    let op: Operation;
    if (sub === "push" && args.length === 4) op = { action: sub, repo: a, worktree: b, branch: more[0] };
    else if (sub === "open-pr" && args.length === 7) {
      op = { action: sub, repo: a, worktree: b, branch: more[0], base: more[1], title: more[2], body: more[3] };
    } else if (sub === "merge" && args.length === 2) op = { action: sub, prUrl: a };
    else if (sub === "answer-review" && args.length === 4) {
      op = { action: sub, prUrl: a, threadId: b, body: more[0], ...(reaction && { reaction }) };
    } else {
      console.error("usage: fleet policy check|decide|reask|show|push <owner/repo> <dir> <branch>|open-pr <owner/repo> <dir> fleet/<unit>-<sha12> <base> <title> <body>|merge <url>|answer-review <url> <thread-id> <body> [--react up|down] [--unit <owner/name#N>]");
      return 2;
    }
    const result = await act(unit ? { ...op, unit } : op);
    return report(result, result.output);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
