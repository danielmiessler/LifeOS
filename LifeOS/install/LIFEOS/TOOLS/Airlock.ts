#!/usr/bin/env bun
// Airlock — single-purpose helper used by the Cloudflare Deploy intent.
//
// Spawns ONE cf CLI invocation with Cloudflare credentials read from
// ~/.claude/.env scoped to the child process only. The parent shell
// environment is never touched, and the helper refuses any verb outside the
// allowlist below — this is not a generic credential injector that arbitrary
// callers can use to exfiltrate via cf.
//
// cf is the only Cloudflare CLI this tool runs (no Wrangler). A leading `cf` argument is accepted and ignored, so
// `Airlock.ts cf deploy` and `Airlock.ts deploy` are the same call.
//
// Usage (only from Deploy.md, never directly from Bash):
//   bun ~/.claude/LIFEOS/TOOLS/Airlock.ts deploy
//   bun ~/.claude/LIFEOS/TOOLS/Airlock.ts d1 migrations apply <database-id> --dir migrations
//   printf '%s' "$VALUE" | bun ~/.claude/LIFEOS/TOOLS/Airlock.ts secret put NAME --name <worker>
//   bun ~/.claude/LIFEOS/TOOLS/Airlock.ts secret put NAME --name <worker> --from-env [ENV_KEY]
//
// `secret put` is the one translated verb. cf's `workers secrets update` takes the
// value as a flag, which would put it in the process list. Airlock instead builds the
// request body and hands it to cf on stdin (`--body @/dev/stdin`), so the value is
// never an argument, never printed, and never returned to the calling session.
// --from-env reads the value from ~/.claude/.env (the deny list blocks reading .env
// in-session, rightly); without it the value comes from Airlock's own stdin.
//
// Exit code mirrors cf's. stdio inherited.

import { spawnSync } from "node:child_process";
/** Pin cf so scheduled and interactive runs use a version that supports the commands Airlock calls. */
export const CF_PACKAGE = "cf@1.0.0-beta.5";
/** Runs the pin's installed bin by full path, never `bunx`, which re-links a shared temp dir per call and broke overlapping calls (CfBin.ts). */
const cfBin = (): string[] => cfCommand(CF_PACKAGE);
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { getEnvPath } from "./Paths";
import { cfCommand } from "./CfBin";
import { invariant } from "./Invariant";
import { parseReviewFlags } from "./Review";
import { deployTarget, prebuiltFingerprint, trackedDirReview } from "./lib/DeployScope";
import { consumeGrant, grantLine, requestGrant } from "./lib/WaiverGrant";
import { DEFAULT_OBSERVABILITY, loadPrivateWorkers, observabilityAfterDeploy, readConfigObservability } from "./Observability";
import { rulesetsRefusal, cfExitForCaller, containsLiveOutcome, currentLiveHead, deleteOutcome, deleteVerifyCall, verifyTarget, configWorkerName, declaredSecretNames, evaluatedWorkerName, DEPLOYED_BUT_CHECK_FAILED, PROBES_AWAITING_EVIDENCE, probeOutcome, retryReason, socialCardOutcome, THROTTLED, withConfirmForce } from "./AirlockChecks";
import { appNameFor, recordDeploy, recordDeployPhase, type DeployOutcome } from "./ReplayAppRows";
import { INITIAL_DEPLOY_PHASE, NEXT_PHASE_AFTER_LAP } from "./lib/DeployInFlight";
import { readVersion } from "./ReleaseRecord";
import { applyCredentials, credentialNames } from "./lib/AirlockCredentials";
import { BEFORE_AIRLOCK, deployBudgetS, deployCommandElapsedS, parsePs, slowDeploy, slowDeployLine } from "./AirlockBudget";
import { afterScopedRecheck, recheckScope, shedOf, shedOutcome } from "./AirlockStage";
import { probeTimeoutMs, ledgerProbeMs, codeVersionBehind, curlRowCount, isaRowsChangedSince, openCriteria, isUnresolved, markerHostFrom, jsonBlock, parseDeployments, restore, rollBack, rowId, sameDeployment, stagedDeploy, type DeployedVersion, type ProbeRun, type StageDeps, type StageResult } from "./AirlockStage";
import { writeEvent, writeEventOnce } from "../REPLAY/index";
import { randomUUID } from "node:crypto";

const ENV_PATH = getEnvPath();

// Verbs the Deploy, Query and Troubleshoot intents are contracted to invoke.
// Anything else is a bug in the caller (or an exfiltration attempt).
const ALLOWED_VERBS = new Set([
  "deploy", "build", "auth", "workers", "d1", "kv", "r2", "queues", "pages",
  "dns", "zones", "observability", "vectorize", "analytics", "cache", "secret",
  "zero-trust", // Access only; narrowed to access/organizations-list below
  "rulesets", // the zone's Single Redirect phase only (get|update, -z required); narrowed below (public #3084)
  "observability-default", // the account observability default: runs Observability.ts, not cf
  "workers-crashes", // hourly Worker crash counts, one fixed read-only analytics query: runs WorkerCrashes.ts, not cf
]);

// Only the token and account id cross into the subprocess, under these two names. Adding more here means
// expanding the trust surface — keep this tight. A project may read them from its own CLOUDFLARE_* pair
// (airlock.json, public discussion #3082); the default pair is unchanged.

function parseEnvFile(path: string): Record<string, string> {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    console.error(`Airlock: cannot read ${path}`);
    process.exit(2);
  }
  const out: Record<string, string> = {};
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq <= 0) continue;
    const key = t.slice(0, eq).trim();
    let value = t.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

let deployLifecycle: { worker: string; pid: number; startedAt: string; phase: string; ended: boolean; outcome?: DeployOutcome } | null = null;
function markDeployOutcome(outcome: DeployOutcome): void {
  if (deployLifecycle && !deployLifecycle.outcome) deployLifecycle.outcome = outcome;
}
function finishDeploy(outcome?: DeployOutcome, exitCode?: number): void {
  if (!deployLifecycle || deployLifecycle.ended) return;
  deployLifecycle.ended = true;
  const resolved: DeployOutcome = outcome ?? deployLifecycle.outcome ?? (exitCode === 0 ? "pass" : "crashed");
  recordDeployPhase("deploy-end", {
    worker: deployLifecycle.worker,
    pid: deployLifecycle.pid,
    phase: deployLifecycle.phase,
    startedAt: deployLifecycle.startedAt,
    outcome: resolved,
    exitCode,
  });
}

function fail(message: string): never {
  markDeployOutcome("refused");
  console.error(`Airlock: ${message}`);
  process.exit(2);
}

/** A check after a successful upload failed: the new version is live, so exit with its own code (AirlockChecks). */
function failLive(message: string): never {
  markDeployOutcome("failed");
  console.error(`Airlock: ${message}`);
  process.exit(DEPLOYED_BUT_CHECK_FAILED);
}

const rawArgs = process.argv.slice(2);
// `--drop-secret NAME` (repeatable) names a live secret the deploy may delete on purpose because
// nothing reads it any more. Only the names given are released; every other undeclared secret
// still stops the deploy. Never reaches cf.
const dropSecrets = new Set<string>();
const withoutDrops: string[] = [];
// `--direct "<reason>"` deploys without the test step (AirlockStage.ts). It is the principal's
// call, like the review waivers; the reason goes to the deploy ledger. Never reaches cf.
let direct: string | undefined;
for (let i = 0; i < rawArgs.length; i++) {
  if (rawArgs[i] === "--direct") {
    const reason = rawArgs[++i];
    if (!reason || reason.startsWith("-") || !reason.trim()) fail('--direct needs a reason: --direct "<why this deploy skips the test step>".');
    direct = reason.trim();
    continue;
  }
  if (rawArgs[i] !== "--drop-secret") { withoutDrops.push(rawArgs[i]); continue; }
  const name = rawArgs[++i];
  if (!name || !/^[A-Z][A-Z0-9_]*$/.test(name)) fail("--drop-secret needs a secret NAME.");
  dropSecrets.add(name);
}
const cfOrNot = withoutDrops[0] === "cf" ? withoutDrops.slice(1) : withoutDrops;
// `--allow-dirty "<reason>"` and `--waive-blockers "<reason>"` belong to the code review, not to
// cf: they are forwarded to Review.ts on a deploy (which records each reason) and never reach cf.
// --allow-dirty lifts only the uncommitted-files block; --waive-blockers lifts model blockers, a
// reviewer outage, an over-limit diff, or a review that could not run, never uncommitted files.
// Review.ts owns the parser, so the retired one-reason override is refused here with the same
// exit-2 message the review prints.
const reviewFlags = parseReviewFlags(cfOrNot);
if (!reviewFlags.ok) fail(reviewFlags.error);
// --past-round-cap lets a span the review has blocked ROUND_CAP (four) times be reviewed again.
// --appeal "<why>" sends a disputed blocker to a second lab under the principal's ship approval (predeploy-review ISC-81).
const { allowDirty, waiveBlockers, pastRoundCap, appeal } = reviewFlags;
const args = reviewFlags.rest;
const verb = args[0];

if (!verb || !ALLOWED_VERBS.has(verb)) {
  console.error(`Airlock: verb "${verb ?? ""}" not in allowlist.`);
  console.error("Allowed verbs:", Array.from(ALLOWED_VERBS).sort().join(", "));
  console.error("If you need a new verb, update the Cloudflare skill's Intents/Deploy.md AND this allowlist.");
  process.exit(2);
}

// A secret never has a dry run. cf's --dry-run prints the request body, and the body is the
// secret value, from stdin or from .env alike, so a preview would put the value into the calling
// session's output (only --from-env was refused). Refused here,
// before any stdin or credential is read.
if (verb === "secret" && args.includes("--dry-run")) {
  fail("--dry-run is refused for `secret put`: cf's dry run prints the request body, which is the secret value. Check the name and worker with `workers secrets list --worker <worker>` instead.");
}

// zero-trust is admitted for Access only (applications, policies, identity providers) plus a
// read of the organization, so sign-in gates can be managed. Gateway, tunnels, devices and the
// rest stay out.
if (verb === "zero-trust") {
  const sub = args[1];
  const read = (sub === "organizations" || sub === "identity-providers") && args[2] === "list";
  if (sub !== "access" && !read) {
    fail(`zero-trust is limited to "access …", "organizations list" and "identity-providers list" (got "${args.slice(1, 3).join(" ")}").`);
  }
}

// rulesets is admitted for one call (public #3084): read or replace the zone's Single Redirect phase entrypoint
// (www → apex and the like), with the zone named on the call. WAF, transform, cache, single-rule edits and
// account-level rulesets stay out (AirlockChecks.rulesetsRefusal).
if (verb === "rulesets") {
  const refusal = rulesetsRefusal(args);
  if (refusal) fail(refusal);
}

// Every deploy gets the independent code review first (LIFEOS/TOOLS/Review.ts). Only exit 0
// deploys. Exit 1 is a blocker, uncommitted files in the deploy dir, or a reviewer outage;
// any other exit (no git repo, git error, crash) also stops the deploy unless --waive-blockers
// names a reason (fail closed). cf deploys the
// directory it runs in (it has no --cwd or --config flag), so the review covers this
// process's cwd. A dry run deploys nothing and skips it.
// A git-ignored cwd is generated build output (the Workflows fleet deploys from cf/build/<Worker>):
// its diff is always empty, so a review scoped to it passes without reading the source that
// produced it. The review then covers the code that build ships: the repository minus every
// other deploy unit, as the target its config names (lib/DeployScope.ts). When that set cannot
// be worked out, the review covers the whole repository.
const isDeploy = verb === "deploy" || (verb === "pages" && args[1] === "deploy");
if (!isDeploy && (allowDirty !== undefined || waiveBlockers !== undefined || pastRoundCap !== undefined)) fail("--allow-dirty, --waive-blockers and --past-round-cap apply to a deploy's code review only; this verb runs no review.");
if (direct !== undefined && verb !== "deploy") fail("--direct applies to `deploy` only: it skips the test step a Worker deploy runs.");
const realDeploy = isDeploy && !args.includes("--dry-run");
if (realDeploy) {
  const pi = args.indexOf("--project-name");
  const startWorker = appNameFor(process.cwd(), { pagesProject: verb === "pages" && pi >= 0 ? args[pi + 1] : null }).app || "unknown";
  const startedAt = new Date().toISOString();
  deployLifecycle = { worker: startWorker, pid: process.pid, startedAt, phase: INITIAL_DEPLOY_PHASE, ended: false };
  recordDeployPhase("deploy-start", { worker: startWorker, pid: process.pid, phase: INITIAL_DEPLOY_PHASE, startedAt }, startedAt);
  process.on("exit", (code) => finishDeploy(undefined, code));
  process.on("uncaughtException", (err) => { finishDeploy("crashed", 1); console.error(err); process.exit(1); });
  process.on("unhandledRejection", (err) => { finishDeploy("crashed", 1); console.error(err); process.exit(1); });
  for (const [sig, num] of [["SIGINT", 2], ["SIGTERM", 15], ["SIGHUP", 1]] as const) {
    process.on(sig, () => { finishDeploy("crashed", 128 + num); process.exit(128 + num); });
  }
}
/**
 * The head of this Worker's last successful, clean deploy whose review ran with no waiver, from the deploy ledger: the code already live, which the review
 * takes as its baseline when the scope has no pass of its own (predeploy-review ISC-68). Null when there is none.
 */
function liveHead(cwd: string): string | null {
  let worker: string | undefined;
  try { worker = configWorkerName(readFileSync(resolve(cwd, "cloudflare.config.ts"), "utf8")) ?? evaluatedWorkerName(cwd); } catch { /* no cf config */ }
  if (!worker) { const t = deployTarget(cwd, { prebuilt: isPrebuilt }); if (!("error" in t)) worker = t.name; }
  const ledger = resolve(LIFEOS_DIR, "MEMORY", "STATE", "deploys.jsonl");
  if (!worker || !existsSync(ledger)) return null;
  const lines = readFileSync(ledger, "utf8").trimEnd().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const r = JSON.parse(lines[i]!) as { worker?: string; cfExit?: number; head?: string; dirty?: boolean; review?: string; reviewWaivers?: Record<string, string> };
      // Only a deploy whose review ran clean is cleared ground: a waived, unreviewed or crashed one stays owed (ISC-57).
      if (r.worker !== worker || r.cfExit !== 0 || r.dirty || typeof r.head !== "string" || !/^[0-9a-f]{40}$/.test(r.head)) continue;
      if (r.review === "ran" && Object.keys(r.reviewWaivers ?? {}).length === 0) return r.head;
    } catch { /* a partial line */ }
  }
  return null;
}

/** --prebuilt: cf uploads the Build Output tree as is, so DeployScope scopes it from its provenance, never a config beside it. */
const isPrebuilt = args.includes("--prebuilt");
/** The prebuilt upload's fingerprint when its review was scoped from provenance; checked again just before cf runs (ISC-89). */
let reviewedPrint: string | undefined;
/** Review.ts's dir argument, plus `--target`/`--path` when a generated deploy dir names the code it ships. */
function reviewScope(cwd: string): string[] {
  const ignored = spawnSync("git", ["check-ignore", "-q", "."], { cwd });
  if (ignored.status !== 0) {
    // A tracked prebuilt dir keeps its whole-dir scope: its upload is the output tree, which only provenance can scope (ISC-87).
    if (isPrebuilt) {
      const shipped = deployTarget(cwd);
      return [cwd, ...("error" in shipped ? [] : shipped.ships.flatMap((p) => ["--ship", p]))];
    }
    // A tracked deploy dir is reviewed as what it bundles, like a generated one (ISC-94); the whole repo when that cannot be read.
    const r = trackedDirReview(cwd);
    console.error(r.target ? `Airlock: reviewing what ${r.target.name} bundles from ${r.target.entry}, with the files that shape and test it.` : `Airlock: reviewing all of ${cwd} (${r.why}).`);
    return r.args;
  }
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" });
  if (top.status !== 0 || !top.stdout.trim()) fail(`deploy dir ${cwd} is git-ignored and its repository root could not be found; refusing an empty review.`);
  const target = deployTarget(cwd, { prebuilt: isPrebuilt });
  // A bundle that no longer matches the files it was built from: a review of today's tree would not be a review of it.
  if ("error" in target && target.stale) fail(`deploy stopped: ${target.error} (the prebuilt bundle no longer matches its sources, so no review of the tree covers it).`);
  if ("error" in target) {
    console.error(`Airlock: ${cwd} is generated (git-ignored) and its shipped code could not be worked out (${target.error}); reviewing the whole repository at ${top.stdout.trim()}.`);
    return [top.stdout.trim()];
  }
  console.error(`Airlock: ${cwd} is generated (git-ignored); reviewing what ${target.name} bundles from ${target.entry}, with the files that shape and test it.`);
  if (isPrebuilt) reviewedPrint = prebuiltFingerprint(cwd);
  return [target.root, "--target", target.name, ...target.paths.flatMap((p) => ["--path", p]), ...target.ships.flatMap((p) => ["--ship", p])];
}
/** The deploy dir itself when git tracks it, else its nearest ancestor that is not ignored. */
function trackedAncestor(cwd: string): string {
  let dir = resolve(cwd);
  while (spawnSync("git", ["check-ignore", "-q", "."], { cwd: dir }).status === 0 && dirname(dir) !== dir) dir = dirname(dir);
  return dir;
}
const LIFEOS_DIR = resolve(import.meta.dir, "..");
// Release record: every deploy ships code its
// version and CHANGELOG already record. Pure git, runs before the review so an unrecorded
// deploy stops in a second. LIFEOS_RELEASE_RECORD_WAIVE="<reason>" deploys anyway only with the principal's grant
// for this folder at this head (WaiverGrant, predeploy-review ISC-60), and the reason goes to the deploy ledger; without
// it the stop names the prepare command and asks the principal nothing (ISC-100).
// Where a deploy's time goes, phase by phase: printed at the end, kept in the
// deploy ledger, and written to AIRLOCK_TIMINGS_FILE when a caller wants them in its own record.
const phaseTimes: Record<string, number> = {};
let phaseMark = Date.now();
const roundTenth = (n: number) => Math.round(n * 10) / 10;
function lap(name: string): void {
  const now = Date.now();
  phaseTimes[name] = roundTenth((phaseTimes[name] ?? 0) + (now - phaseMark) / 1000);
  phaseMark = now;
  if (deployLifecycle && !deployLifecycle.ended) {
    const next = verb === "deploy" ? NEXT_PHASE_AFTER_LAP[name] : name === "release record + review" ? "Deploying" : undefined;
    if (next) {
      deployLifecycle.phase = next;
      recordDeployPhase("deploy-phase", { worker: deployLifecycle.worker, pid: deployLifecycle.pid, phase: next, startedAt: deployLifecycle.startedAt });
    }
  }
}
// The deploy command's build and checks ran before this process started, and their time is part of the
// deploy (ISC-261). With no deploy command above this process the row is absent: unmeasured, never zero.
if (realDeploy) {
  try {
    const ps = spawnSync("ps", ["-axo", "pid=,ppid=,etime=,command="], { encoding: "utf8", timeout: 5_000 });
    const before = deployCommandElapsedS(parsePs(ps.stdout ?? ""), process.pid);
    if (before !== null) phaseTimes[BEFORE_AIRLOCK] = before;
  } catch { /* unmeasured */ }
}
/** The stage deps with each call's seconds summed under "stage: <dep>" ("stage: cf <verb> <noun>" for cf). */
function timedDeps(d: StageDeps): StageDeps {
  const out: Record<string, unknown> = { ...d };
  for (const [k, v] of Object.entries(d)) {
    if (typeof v !== "function") continue;
    out[k] = (...a: unknown[]) => {
      const t = Date.now();
      try { return (v as (...x: unknown[]) => unknown)(...a); }
      finally {
        const key = `stage: ${k === "cf" && Array.isArray(a[0]) ? `cf ${(a[0] as string[]).slice(0, 2).join(" ")}` : k}`;
        phaseTimes[key] = roundTenth((phaseTimes[key] ?? 0) + (Date.now() - t) / 1000);
      }
    };
  }
  return out as unknown as StageDeps;
}

let releaseRecordNote = "not run";
if (isDeploy && !args.includes("--dry-run")) {
  // The record is found from the nearest tracked folder above a generated deploy dir, so a Worker built into an ignored
  // out/ under a larger repo keeps its own nested record (ReleaseRecord recordRoot); the code review below still
  // covers the whole repo.
  const record = spawnSync("bun", [resolve(LIFEOS_DIR, "TOOLS", "ReleaseRecord.ts"), "check", trackedAncestor(process.cwd())], { stdio: "inherit" });
  const waive = process.env.LIFEOS_RELEASE_RECORD_WAIVE?.trim();
  const recordSubject = { dir: trackedAncestor(process.cwd()), head: spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim() || "none" };
  if (record.status === 0) releaseRecordNote = "ok";
  else if (waive && consumeGrant("release-record", recordSubject)) { releaseRecordNote = `waived: ${waive}`; console.error(`Airlock: release record not current; deploying on LIFEOS_RELEASE_RECORD_WAIVE (${waive}).`); }
  // ISC-100: a missing record is the agent's chore, never the principal's question; the grant line is printed only when
  // the agent has already named an emergency with LIFEOS_RELEASE_RECORD_WAIVE.
  else if (!waive) fail(`deploy stopped: the release record above does not cover this code. Run the prepare command the check above names (bun ${resolve(LIFEOS_DIR, "TOOLS", "ReleaseRecord.ts")} prepare <repo> --notes "<what shipped>", with --isc in a repo with an ISA), then deploy again. This is not a question for the principal: do not ask them.`);
  else fail(`deploy stopped: the release record above does not cover this code. Run the prepare command it names, then deploy again. LIFEOS_RELEASE_RECORD_WAIVE needs the principal's grant: show the principal "${grantLine("release-record", requestGrant("release-record", recordSubject, `deploy without a release record: ${basename(recordSubject.dir)}`))}"; the principal's "y" grants one deploy with LIFEOS_RELEASE_RECORD_WAIVE="<reason>".`);
}
// ISC-70: Before review, ensure HEAD includes the live commit so deploy cannot discard live changes.
if (isDeploy) {
  const cwd = process.cwd();
  let worker: string | undefined;
  try { worker = configWorkerName(readFileSync(resolve(cwd, "cloudflare.config.ts"), "utf8")) ?? evaluatedWorkerName(cwd); } catch { /* no cf config */ }
  if (!worker) { const t = deployTarget(cwd, { prebuilt: args.includes("--prebuilt") }); if (!("error" in t)) worker = t.name; }
  const ledgerPath = resolve(LIFEOS_DIR, "MEMORY", "STATE", "deploys.jsonl");
  if (worker && existsSync(ledgerPath)) {
    const git = (a: string[]) => spawnSync("git", a, { cwd, encoding: "utf8" });
    const outcome = containsLiveOutcome(currentLiveHead(readFileSync(ledgerPath, "utf8"), worker), worker, {
      inRepo: () => git(["rev-parse", "--is-inside-work-tree"]).status === 0,
      has: (sha) => git(["cat-file", "-e", `${sha}^{commit}`]).status === 0,
      fetch: () => { git(["fetch", "-q", "origin"]); },
      isAncestor: (sha) => git(["merge-base", "--is-ancestor", sha, "HEAD"]).status === 0,
    });
    if (!outcome.ok) fail(outcome.error);
  }
}
let reviewNote = "not run";
if (isDeploy && !args.includes("--dry-run")) {
  const reviewTool = resolve(LIFEOS_DIR, "TOOLS", "Review.ts");
  const reviewArgs = [
    reviewTool, ...reviewScope(process.cwd()), ...((h) => (h ? ["--live", h] : []))(liveHead(process.cwd())),
    ...(allowDirty !== undefined ? ["--allow-dirty", allowDirty] : []),
    ...(waiveBlockers !== undefined ? ["--waive-blockers", waiveBlockers] : []),
    ...(pastRoundCap !== undefined ? ["--past-round-cap", pastRoundCap] : []),
    ...(appeal !== undefined ? ["--appeal", appeal] : []),
  ];
  const review = spawnSync("bun", reviewArgs, { stdio: "inherit" });
  if (review.status === 1) fail("deploy stopped by the code review above.");
  // A review that crashed or was killed never ships, waiver or not: a reviewer outage is handled inside the review,
  // which requests the grant itself (predeploy-review ISC-54).
  if (review.status !== 0) fail(`code review did not run (exit ${review.status}); deploy stopped. Fix the error above and deploy again.`);
  reviewNote = waiveBlockers !== undefined || allowDirty !== undefined ? "ran, with a waiver" : "ran";
}
if (isDeploy) { lap("release record + review"); }
// Each waiver given on this deploy, verbatim, for the deploy ledger.
const reviewWaivers = { ...(allowDirty !== undefined ? { allowDirty } : {}), ...(waiveBlockers !== undefined ? { waiveBlockers } : {}), ...(pastRoundCap !== undefined ? { pastRoundCap } : {}) };

const envFile = parseEnvFile(ENV_PATH);
const childEnv: Record<string, string> = { ...(process.env as Record<string, string>) };
const credNames = credentialNames(process.cwd());
if ("error" in credNames) fail(credNames.error);
applyCredentials(childEnv, envFile, credNames);
if (credNames.custom) console.error(`Airlock: this project's airlock.json names ${credNames.token} and ${credNames.account}.`);
if (!childEnv.CLOUDFLARE_API_TOKEN) fail(`no ${credNames.token} in ${ENV_PATH}`);

// `observability-default audit|apply` is the account-wide observability default (Observability.ts).
// It calls the script-settings API, which cf has no command for, with the same master token.
if (verb === "observability-default") {
  if (!childEnv.CLOUDFLARE_ACCOUNT_ID) fail(`no ${credNames.account} in ${ENV_PATH}`);
  const tool = resolve(import.meta.dir, "Observability.ts");
  const r = spawnSync("bun", [tool, ...args.slice(1)], { stdio: "inherit", env: childEnv });
  process.exit(r.status ?? 2);
}

// `workers-crashes [--hours N]` is Bunker's crash read (WorkerCrashes.ts): one fixed analytics query, no
// query text from the caller, so this verb cannot be used to send the token anywhere else.
if (verb === "workers-crashes") {
  if (!childEnv.CLOUDFLARE_ACCOUNT_ID) fail(`no ${credNames.account} in ${ENV_PATH}`);
  const tool = resolve(import.meta.dir, "WorkerCrashes.ts");
  const r = spawnSync(process.execPath, [tool, ...args.slice(1)], { stdio: "inherit", env: childEnv });
  process.exit(r.status ?? 2);
}

// Throttle signal shared by the secrets check and the cf run (see the retry note below).
const MAX_ATTEMPTS = 5;

// Secrets check (a deploy that drops undeclared secrets takes a live app down). cf deploy
// keeps only the secrets cloudflare.config.ts declares as bindings.secret(), and each
// kept value comes from the newest uploaded version, which a rollback does not change.
// Before a deploy: every secret on the live version must be declared, and every declared
// secret needs a value, either on the newest version or in --secrets-file. After it: the
// new version must carry every declared secret. Either failure stops with the names.
const CONFIG_PATH = resolve(process.cwd(), "cloudflare.config.ts");

function cfJson(cfCall: string[]): unknown {
  for (let attempt = 1; ; attempt++) {
    const r = spawnSync(cfBin()[0]!, [...cfBin().slice(1), ...cfCall, "-q"], { env: childEnv, encoding: "utf8" });
    const text = `${r.stdout}${r.stderr}`;
    if (r.status === 0) {
      const start = r.stdout.search(/[[{]/);
      if (start === -1) fail(`secrets check: no JSON from cf ${cfCall.slice(0, 3).join(" ")}.`);
      return JSON.parse(r.stdout.slice(start));
    }
    if (THROTTLED.test(text) && attempt < MAX_ATTEMPTS) {
      Bun.sleepSync(35_000);
      continue;
    }
    if (/not found|10007/i.test(text)) return null;
    fail(`secrets check: cf ${cfCall.slice(0, 3).join(" ")} failed; deploy not attempted.\n${text.slice(0, 400)}`);
  }
}

type NamedBinding = { name: string; type: string };
const SECRET_TYPES = new Set(["secret_text", "secret_key"]);

function latestSecretNames(worker: string): Set<string> {
  const list = (cfJson(["workers", "secrets", "list", "--worker", worker]) ?? []) as NamedBinding[];
  return new Set(list.map((s) => s.name));
}

// The newest deployment's versions, read once by the secrets check; the test step puts them back
// exactly on any failure. null: the Worker has no deployment yet, so there is nothing live to protect.
let liveDeployment = null as DeployedVersion[] | null;

function liveSecretNames(worker: string): Set<string> {
  const deployments = cfJson(["workers", "deployments", "list", "--worker", worker]) as
    | { deployments?: { versions: DeployedVersion[] }[] }
    | null;
  const live = deployments?.deployments?.[0]?.versions ?? [];
  liveDeployment = live.length ? live.map(({ version_id, percentage }) => ({ version_id, percentage })) : null;
  const names = new Set<string>();
  for (const { version_id } of live) {
    const version = cfJson(["workers", "versions", "get", version_id, "--worker-id", worker]) as { bindings?: NamedBinding[] } | null;
    for (const b of version?.bindings ?? []) if (SECRET_TYPES.has(b.type)) names.add(b.name);
  }
  return names;
}

function secretsFileNames(path: string): Set<string> {
  const text = readFileSync(resolve(process.cwd(), path), "utf8");
  if (text.trimStart().startsWith("{")) return new Set(Object.keys(JSON.parse(text)));
  return new Set(Object.keys(parseEnvFile(resolve(process.cwd(), path))));
}

let secretsGate: { worker: string; declared: string[] } | undefined;
// A dry run runs the check too (it reads Cloudflare, writes nothing); only the after-check needs a real deploy.
if (verb === "deploy") {
  let config = "";
  try {
    config = readFileSync(CONFIG_PATH, "utf8");
  } catch {
    // No cf config here (unconverted or Pages-style project): nothing to check.
  }
  // Both reads skip comments: cf compiles the config, so a commented-out name or secret declares nothing.
  // A literal name is read from the text; a computed one is read by evaluating the config the way cf compiles it.
  const worker = configWorkerName(config) ?? (config ? evaluatedWorkerName(process.cwd()) : undefined);
  // A config the check cannot read is refused, never skipped: a computed worker name would
  // otherwise let a deploy past this check with no warning.
  if (config && !worker) fail("secrets check: cloudflare.config.ts yields no worker name, neither as a literal (name: \"<worker>\") nor when evaluated, so its secrets cannot be checked.");
  // Observability is the account default on every Worker (Observability.ts). It is applied after
  // the deploy whatever the config says; a config that switches it off is overridden, loudly.
  // A Worker listed in USER/CONFIG/observability-private.json is held with logs off instead, so its
  // opt-out is the intended state and earns no warning.
  if (config) {
    const obs = readConfigObservability(config);
    if (obs.optOuts.length && !(worker && loadPrivateWorkers().has(worker))) {
      const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).stdout?.trim() || process.cwd();
      console.error(`Airlock: WARNING ${top} turns off ${obs.optOuts.join(", ")} in cloudflare.config.ts; the account default (logs on, traces at ${DEFAULT_OBSERVABILITY.traces.head_sampling_rate}) is applied after the deploy anyway. Remove the opt-out from the config.`);
    }
  }
  if (worker) {
    const declared = declaredSecretNames(config);
    const fileIndex = args.indexOf("--secrets-file");
    const fromFile = fileIndex === -1 ? new Set<string>() : secretsFileNames(args[fileIndex + 1]);
    const live = liveSecretNames(worker);
    const latest = latestSecretNames(worker);
    const undeclared = [...live].filter((n) => !declared.includes(n) && !dropSecrets.has(n));
    const dropping = [...live].filter((n) => dropSecrets.has(n));
    if (dropping.length) console.error(`Airlock: ${worker} will drop ${dropping.join(", ")} on purpose (--drop-secret).`);
    if (undeclared.length) {
      fail(`${worker} has live secrets that cloudflare.config.ts does not declare, and cf deploy would delete them: ${undeclared.join(", ")}.\nAdd each as NAME: bindings.secret() under env, then deploy again.`);
    }
    const noValue = declared.filter((n) => !latest.has(n) && !fromFile.has(n));
    if (noValue.length) {
      fail(`${worker}: these declared secrets have no value on the newest version, so the deploy would ship without them: ${noValue.join(", ")}.\nPass --secrets-file <file> with their values (JSON or .env; names beyond the declared set are refused).`);
    }
    const extra = [...fromFile].filter((n) => !declared.includes(n));
    if (extra.length) fail(`--secrets-file holds names the config does not declare: ${extra.join(", ")}. Keep only declared secrets in it.`);
    secretsGate = { worker, declared };
    console.error(`Airlock: secrets check passed for ${worker} (${declared.length} declared, ${live.size} live).`);
  }
  lap("secrets check");
}

let cfArgs = withConfirmForce(args);
let stdinValue: string | undefined;

if (verb === "secret") {
  // secret put <NAME> --name <worker> [--from-env [ENV_KEY]]
  if (args[1] !== "put") fail("only `secret put` is supported; list with `workers secrets list`.");
  const secretName = args[2];
  if (!secretName || secretName.startsWith("-")) fail("`secret put` needs the secret name.");
  const nameIndex = args.indexOf("--name");
  const worker = nameIndex === -1 ? undefined : args[nameIndex + 1];
  if (!worker || worker.startsWith("-")) fail("`secret put` needs --name <worker>.");

  let value: string;
  const fromEnvIndex = args.indexOf("--from-env");
  if (fromEnvIndex !== -1) {
    const explicitKey = args[fromEnvIndex + 1];
    const sourceKey = explicitKey && !explicitKey.startsWith("-") ? explicitKey : secretName;
    const found = envFile[sourceKey];
    if (!found) fail(`no ${sourceKey} in ${ENV_PATH}`);
    console.error(`Airlock: ${sourceKey} → secret ${secretName} on ${worker}`);
    value = found;
  } else {
    value = readFileSync(0, "utf8").replace(/\r?\n$/, "");
    if (!value) fail("`secret put` read an empty value on stdin.");
  }

  stdinValue = JSON.stringify({ name: secretName, text: value, type: "secret_text" });
  // No --dry-run reaches here: it is refused for `secret` before the value is read (see above).
  cfArgs = ["workers", "secrets", "update", secretName, "--worker", worker, "--type", "secret_text", "--body", "@/dev/stdin", "-q"];
}

// Cloudflare rate-limits the whole account (API error 971 / HTTP 429) and says how long
// to wait. A throttled call is retried after that wait, up to MAX_ATTEMPTS, so a busy
// account never turns a deploy into a manual rerun. Output streams live and is also scanned for the signal.

async function pump(stream: ReadableStream<Uint8Array>, sink: NodeJS.WriteStream): Promise<string> {
  let seen = "";
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    sink.write(chunk);
    seen += decoder.decode(chunk, { stream: true });
  }
  return seen;
}

async function runCf(): Promise<{ code: number; output: string }> {
  const child = Bun.spawn([...cfBin(), ...cfArgs], {
    stdin: stdinValue === undefined ? "inherit" : new TextEncoder().encode(stdinValue),
    stdout: "pipe",
    stderr: "pipe",
    env: childEnv,
  });
  const [out, err] = await Promise.all([pump(child.stdout, process.stdout), pump(child.stderr, process.stderr)]);
  return { code: await child.exited, output: out + err };
}

// A throttle waits what Cloudflare asks; a dropped connection on a deploy waits 10s, then 30s (retryReason).
const NETWORK_WAITS_S = [10, 30];
async function runCfWithRetries(): Promise<{ code: number; output: string }> {
  let attempt = 1;
  let networkRetries = 0;
  // The upload must be the tree the review was scoped to: a rebuild during the review would ship unread code (ISC-89).
  if (reviewedPrint !== undefined && prebuiltFingerprint(process.cwd()) !== reviewedPrint) fail("deploy stopped: the prebuilt output changed after its review was scoped; rebuild and deploy again.");
  let r = await runCf();
  while (r.code !== 0 && attempt < MAX_ATTEMPTS) {
    const reason = retryReason(r.output, isDeploy);
    let waitS: number;
    if (reason === "throttled") {
      const retryAfter = Number(r.output.match(/wait (\d+) second/)?.[1] ?? 30);
      waitS = Math.min(Math.max(retryAfter, 5), 120) + 2;
      console.error(`Airlock: Cloudflare throttled the account; retrying in ${waitS}s (attempt ${attempt + 1} of ${MAX_ATTEMPTS}).`);
    } else if (reason === "network" && networkRetries < NETWORK_WAITS_S.length) {
      waitS = NETWORK_WAITS_S[networkRetries++]!;
      console.error(`Airlock: the connection to Cloudflare dropped mid-deploy; retrying the deploy in ${waitS}s (attempt ${attempt + 1}).`);
    } else break;
    await Bun.sleep(waitS * 1000);
    attempt += 1;
    r = await runCf();
  }
  return r;
}

const isaPath = resolve(process.cwd(), "ISA.md");
const bunker = resolve(LIFEOS_DIR, "PULSE", "Bunker", "bin", "bunker.ts");

// Probes run concurrently: Bunker keeps each criterion's stages in order and gives the same verdicts
// as a serial run. AIRLOCK_PROBE_JOBS=1 forces serial for an app whose rows share state.
const probeJobs = String(Math.max(1, Number.parseInt(process.env.AIRLOCK_PROBE_JOBS ?? "8", 10) || 8));

/** The app's ISA asserts (Bunker's fast lane). `extraEnv` reaches every row's shell. */
/** The longest ISA probe run that finished in this deploy; later runs get twice that before they count as unfinished (ISC-81). */
let longestProbeMs = 0;
let probeSeeded = false;
function runIsaProbes(extraEnv: Record<string, string> = {}, only?: string[]): ProbeRun & { summary: string } {
  if (!probeSeeded) {
    // Before a run in this deploy has finished, start from this worker's recent ledger runs, so the first limit fits the suite (ISC-81).
    probeSeeded = true;
    try {
      if (secretsGate?.worker) longestProbeMs = Math.max(longestProbeMs, ledgerProbeMs(readFileSync(resolve(LIFEOS_DIR, "MEMORY", "STATE", "deploys.jsonl"), "utf8"), secretsGate.worker));
    } catch { /* no ledger yet: the floor holds */ }
  }
  const started = Date.now();
  const p = spawnSync("bun", [bunker, "test", "--isa", isaPath, "--asserts", "--jobs", probeJobs, ...(only?.length ? ["--isc", only.join(",")] : [])], { encoding: "utf8", timeout: probeTimeoutMs(longestProbeMs), env: { ...(process.env as Record<string, string>), ...extraEnv } });
  // Only a full run that finished measures the suite: a scoped or cut-off run says nothing about how long the whole one takes.
  if (!only?.length && p.signal === null && p.status !== null && !p.error) longestProbeMs = Math.max(longestProbeMs, Date.now() - started);
  const lines = `${p.stdout ?? ""}`.split("\n");
  const failing = lines.filter((l) => l.startsWith("❌"));
  // A run that did not finish (timeout, crash, signal) verified nothing, so it fails like a failing probe.
  const summary = (lines.find((l) => / passed · /.test(l)) ?? "").trim();
  return { outcome: probeOutcome(p.status, p.signal, failing.length, summary), failing, summary, shed: shedOf(`${p.stdout ?? ""}`) };
}

/** One cf call for the test step, through the same token and throttle wait as every other call. */
function cfStep(cfCall: string[]): { code: number; output: string } {
  for (let attempt = 1; ; attempt++) {
    const r = spawnSync(cfBin()[0]!, [...cfBin().slice(1), ...cfCall], { env: childEnv, encoding: "utf8" });
    const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    if (r.status !== 0 && THROTTLED.test(output) && attempt < MAX_ATTEMPTS) { Bun.sleepSync(35_000); continue; }
    return { code: r.status ?? 1, output };
  }
}

/** Whether Cloudflare serves preview URLs for `worker` (the script's subdomain setting); null when unreadable. */
async function previewsOn(worker: string): Promise<boolean | null> {
  const account = childEnv.CLOUDFLARE_ACCOUNT_ID;
  if (!account) return null;
  try {
    const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${encodeURIComponent(worker)}/subdomain`, { headers: { Authorization: `Bearer ${childEnv.CLOUDFLARE_API_TOKEN}` }, signal: AbortSignal.timeout(15_000) });
    const body = (await r.json()) as { success?: boolean; result?: { previews_enabled?: boolean } };
    return body.success && typeof body.result?.previews_enabled === "boolean" ? body.result.previews_enabled : null;
  } catch {
    return null;
  }
}

function currentDeployment(worker: string): DeployedVersion[] | null {
  const r = cfStep(["workers", "deployments", "list", "--worker", worker, "-q"]);
  if (r.code !== 0) return null;
  return parseDeployments(r.output);
}

/** Workers Logs: the version that served the request whose URL contains `path`. Private Workers keep no request logs to ask. */
function servedBy(worker: string, path: string, sinceMs: number): { version: string | null } | { unavailable: string } {
  if (loadPrivateWorkers().has(worker)) return { unavailable: `${worker} is a private Worker with no request logs` };
  const body = {
    queryId: "lifeos-airlock-reach", dry: true, timeframe: { from: sinceMs, to: Date.now() }, view: "events", limit: 10,
    parameters: { filters: [
      { key: "$workers.scriptName", operation: "eq", type: "string", value: worker },
      { key: "$workers.event.request.url", operation: "includes", type: "string", value: path },
    ] },
  };
  // Use the REST API directly because the pinned cf lacks `observability telemetry query`.
  // The token goes to curl on stdin as a config line, never on argv.
  const account = childEnv.CLOUDFLARE_ACCOUNT_ID;
  if (!account || !childEnv.CLOUDFLARE_API_TOKEN) return { unavailable: "no account id or token for the Workers Logs query" };
  const q = spawnSync("curl", ["-q", "-s", "-m", "20", "-K", "-", "-H", "Content-Type: application/json", "--data-binary", JSON.stringify(body), `https://api.cloudflare.com/client/v4/accounts/${account}/workers/observability/telemetry/query`], { input: `header = "Authorization: Bearer ${childEnv.CLOUDFLARE_API_TOKEN}"\n`, encoding: "utf8" });
  if (q.status !== 0) return { unavailable: `the Workers Logs query failed (curl exit ${q.status})` };
  try {
    const answer = JSON.parse(q.stdout) as { success?: boolean; errors?: { message?: string }[]; result?: { events?: { events?: { $workers?: { scriptVersion?: { id?: string }; event?: { request?: { url?: string } } } }[] } } };
    if (!answer.success) return { unavailable: `the Workers Logs query was refused (${answer.errors?.[0]?.message ?? "no reason given"})` };
    const parsed = answer.result ?? {};
    const hit = (parsed.events?.events ?? []).find((e) => e.$workers?.event?.request?.url?.includes(path) && e.$workers.scriptVersion?.id);
    return { version: hit?.$workers?.scriptVersion?.id?.toLowerCase() ?? null };
  } catch {
    return { unavailable: "the Workers Logs answer was not JSON" };
  }
}

/** Whether `host` is this Worker's: named in its cloudflare.config.ts (domains, routes) or its own workers.dev host. */
function servesHost(worker: string, host: string): boolean {
  if (host.startsWith(`${worker.toLowerCase()}.`) && host.endsWith(".workers.dev")) return true;
  const config = existsSync(CONFIG_PATH) ? readFileSync(CONFIG_PATH, "utf8").toLowerCase() : "";
  return new RegExp(`["'\`/.*]${host.replace(/\./g, "\\.")}["'\`/]`).test(config);
}

/** Row ids this deploy's ISA changed since the commit that shipped `liveVersionId`; null when no ledger entry or git diff can say. */
function rowsChangedSinceLive(worker: string, liveVersionId: string | undefined): Set<string> | null {
  const ledger = resolve(LIFEOS_DIR, "MEMORY", "STATE", "deploys.jsonl");
  if (!liveVersionId || !existsSync(ledger)) return null;
  const heads = new Map<string, string>();
  for (const line of readFileSync(ledger, "utf8").split("\n")) {
    try {
      const e = JSON.parse(line) as { worker?: string; versionId?: string; cfExit?: number; head?: string };
      if (e.worker === worker && e.versionId && e.cfExit === 0 && typeof e.head === "string" && /^[0-9a-f]{7,40}$/.test(e.head)) heads.set(e.versionId, e.head);
    } catch { /* a torn line is skipped */ }
  }
  // A secret change cuts a new version with the live code and no ledger row; its code version has one.
  const codeVersion = heads.has(liveVersionId) ? liveVersionId : codeVersionBehind(liveVersionId, deploymentHistory(worker), (id) => versionTrigger(worker, id));
  const head = codeVersion ? heads.get(codeVersion) ?? null : null;
  return head ? isaRowsChangedSince(isaPath, head) : null;
}

/** Version ids the Worker's recent deployments served, newest first. */
function deploymentHistory(worker: string): string[] {
  const r = cfStep(["workers", "deployments", "list", "--worker", worker, "--per-page", "20", "-q"]);
  if (r.code !== 0) return [];
  try {
    const d = JSON.parse(jsonBlock(r.output) ?? "") as { deployments?: { versions: DeployedVersion[] }[] };
    return (d.deployments ?? []).flatMap((x) => x.versions.filter((v) => v.percentage > 0).map((v) => v.version_id));
  } catch {
    return [];
  }
}

/** What made Cloudflare cut this version (`secret`, `version_upload`, …), or null when unreadable. */
function versionTrigger(worker: string, versionId: string): string | null {
  const r = cfStep(["workers", "versions", "get", versionId, "--worker-id", worker, "-q"]);
  if (r.code !== 0) return null;
  try {
    const v = JSON.parse(jsonBlock(r.output) ?? "") as { annotations?: Record<string, string> };
    return v.annotations?.["workers/triggered_by"] ?? null;
  } catch {
    return null;
  }
}

let previewsKnown: boolean | null = null;
const stageDeps: StageDeps = {
  cf: cfStep,
  current: currentDeployment,
  previewsEnabled: () => previewsKnown,
  sleep: (ms) => Bun.sleepSync(ms),
  versionSecrets: (worker, versionId) => {
    const v = cfJson(["workers", "versions", "get", versionId, "--worker-id", worker]) as { bindings?: NamedBinding[] } | null;
    return new Set((v?.bindings ?? []).filter((b) => SECRET_TYPES.has(b.type)).map((b) => b.name));
  },
  probes: (env, only) => runIsaProbes(env, only),
  now: () => Date.now(),
  // -q skips any .curlrc, so the one header sent is this one.
  // -D - prints the response headers; a Worker that echoes its version answers with x-worker-version (Airlock ISC-80).
  mark: (url, header) => {
    const r = spawnSync("curl", ["-q", "-s", "-o", "/dev/null", "-D", "-", "--max-time", "10", "-H", header, url], { timeout: 15_000, encoding: "utf8" });
    return `${r.stdout ?? ""}`.match(/^x-worker-version:\s*([0-9a-f-]{36})\s*$/im)?.[1] ?? null;
  },
  servedBy,
  event: ({ severity, title, summary, ref }) => writeEvent({ id: randomUUID(), source: "airlock", ts: new Date().toISOString(), kind: "infra", severity, title, summary, ref, url: null, privacy_class: "personal", dedup_key: ref }).ok,
  log: (m) => console.error(`Airlock: ${m}`),
};

// The test step (AirlockStage.ts): a Worker that is already live, with an ISA to test against,
// gets its new version uploaded hidden, tested, and promoted by id. A first deploy has nothing live
// to protect, and --direct is the principal's skip; both deploy the old way and say so in the ledger.
let stage: StageResult | null = null;
let stageNote = "not run";
const stageable = verb === "deploy" && realDeploy && !!secretsGate && existsSync(isaPath) && existsSync(bunker);
let run: { code: number; output: string };
if (stageable && direct === undefined && liveDeployment) {
  const worker = secretsGate!.worker;
  previewsKnown = await previewsOn(worker);
  try {
    const isaText = readFileSync(isaPath, "utf8");
    const liveId = liveDeployment.find((v) => v.percentage > 0)?.version_id;
    stage = stagedDeploy(timedDeps(stageDeps), { worker, live: liveDeployment, deployArgs: args, declaredSecrets: secretsGate!.declared, curlRows: curlRowCount(isaText), markerHost: markerHostFrom(isaText, (h) => servesHost(worker, h)), changedRows: rowsChangedSinceLive(worker, liveId), openRows: openCriteria(isaText) });
  } catch (e) {
    // A crash part-way must not leave the hidden version in the deployment: put the snapshot back.
    // Only while traffic still matches the snapshot: a promoted version or a peer's deploy is left alone.
    const snapshot = liveDeployment.filter((v) => v.percentage > 0);
    const untouched = sameDeployment((currentDeployment(worker) ?? []).filter((v) => v.percentage > 0), snapshot);
    const back = untouched && restore(stageDeps, worker, snapshot);
    const after = back ? `${worker}'s live deployment was put back` : untouched ? `putting ${worker}'s live deployment back FAILED` : `${worker}'s traffic no longer matches the snapshot, so it was left alone`;
    stage = { kind: "refused", versionId: null, test: "not run", reason: `the test step crashed (${(e as Error).message}); ${after}. Check \`workers deployments list --worker ${worker}\`.` };
  }
  stageNote = stage.kind === "promoted" ? `promoted ${stage.versionId} after its test (${stage.test}); triggers ${stage.triggers}` : `refused: ${stage.reason}`;
  run = { code: stage.kind === "promoted" ? 0 : 1, output: "" };
} else {
  if (stageable) stageNote = direct !== undefined ? `skipped: --direct (${direct})` : "skipped: no live deployment, nothing to protect";
  else if (verb === "deploy" && realDeploy) stageNote = direct !== undefined ? `skipped: --direct (${direct})` : "skipped: no ISA.md or no literal worker name to test against";
  if (stageNote !== "not run") console.error(`Airlock: test step ${stageNote}.`);
  run = await runCfWithRetries();
}
if (verb === "deploy") lap("stage (upload, hidden test, promote)");
let secretsLost: string[] = [];
if (run.code === 0 && secretsGate && realDeploy) {
  const kept = latestSecretNames(secretsGate.worker);
  secretsLost = secretsGate.declared.filter((n) => !kept.has(n));
  if (!secretsLost.length) console.error(`Airlock: ${secretsGate.worker} carries all ${secretsGate.declared.length} declared secrets after the deploy.`);
}

// cf deploy uploads the observability the config declares, so a config without traces (or with
// logs off) turns them off on every deploy. The default goes back on right after the deploy and is
// read back. The deploy is already live, so a failure here warns loudly and is ledgered; it never
// changes the exit code.
let observability = "not applied (no literal worker name)";
if (run.code === 0 && realDeploy && secretsGate) {
  observability = await observabilityAfterDeploy({ token: childEnv.CLOUDFLARE_API_TOKEN, account: childEnv.CLOUDFLARE_ACCOUNT_ID ?? "" }, secretsGate.worker);
  console.error(`Airlock: observability after deploy — ${observability}`);
  if (observability.startsWith("failed")) {
    console.error(`Airlock: WARNING — ${secretsGate.worker} is live but its observability is NOT at the default (logs on, traces at ${DEFAULT_OBSERVABILITY.traces.head_sampling_rate}). Fix with: bun ~/.claude/LIFEOS/TOOLS/Airlock.ts observability-default apply --worker ${secretsGate.worker}`);
  }
}

// After a successful deploy, the app's ISA probes run against what just went live (Bunker's
// fast lane, asserts only). Before the deploy they would test the previous version, so they
// run here. Bunker exits 1 on a failing probe; exit 2 (manual rows awaiting attestation,
// gated rows) is unresolved evidence, never a failure.
if (verb === "deploy") lap("secrets + observability after");
let probes = "no ISA";
// A promoted version whose live probes fail is rolled back to what served before, with no human,
// and the rollback is a Replay event; Vigil decides whether it texts (Airlock ISA ISC-71).
let rolledBack: { restored: boolean; recorded: boolean } | null = null;
let onlyPreexisting = false;
if (run.code === 0 && realDeploy && existsSync(isaPath) && existsSync(bunker)) {
  const p = runIsaProbes();
  probes = p.outcome;
  console.error(`Airlock: ISA probes after deploy — ${p.summary || probes}`);
  for (const l of p.failing) console.error(`  ${l}`);
  // An unresolved run (exit 2) found nothing wrong, so it is reported below, never rolled back.
  // Rows already failing on the old version before the upload never roll a deploy back.
  const fresh = (failing: string[]) => stage?.kind === "promoted" ? failing.filter((l) => { const id = rowId(l); return !id || !stage.preexisting.includes(id); }) : failing;
  let freshLive = fresh(p.failing);
  // Rows Bunker shed after timeouts never ran, so this run proves neither a pass nor old backlog (ISC-272).
  let shed = p.shed ?? 0;
  // A failure immediately after promotion can be transient. Recheck fresh failures after a short wait and roll
  // back only when the same row fails both times.
  if (stage?.kind === "promoted" && freshLive.length && /^fail \(\d+\)$/.test(probes)) {
    console.error(`Airlock: ${freshLive.map((l) => rowId(l) ?? l).join(", ")} failed but passed before this deploy; probing again in 20s before any rollback.`);
    Bun.sleepSync(20_000);
    // Only the newly failing rows run again; a line with no row id keeps the whole suite (ISC-271).
    const scope = recheckScope(freshLive);
    const again = runIsaProbes({}, scope ?? undefined);
    // A recheck that exits without identifying a failing row leaves the result unresolved. Rollback requires
    // a named row to fail twice.
    if (again.outcome !== "pass" && again.failing.length === 0) {
      console.error(`Airlock: recheck — ${again.summary || again.outcome}; it named no failing row, so nothing failed twice and nothing is rolled back.`);
      probes = `fail: probes unresolved (the recheck ended ${again.outcome} without naming a failing row; rerun the ISA probes)`;
      freshLive = [];
    } else if (again.shed) {
      console.error(`Airlock: recheck — ${again.shed} rows never ran (Bunker shed them after timeouts), so nothing is proven to fail twice and nothing is rolled back.`);
      probes = shedOutcome(again.shed);
      freshLive = [];
    } else {
    const failedAgain = new Set(fresh(again.failing).map((l) => rowId(l) ?? l));
    freshLive = freshLive.filter((l) => failedAgain.has(rowId(l) ?? l));
    console.error(`Airlock: recheck — ${again.summary || again.outcome}; ${freshLive.length ? `still failing: ${freshLive.map((l) => rowId(l) ?? l).join(", ")}` : "every new failure passed the second time"}.`);
    if (!freshLive.length && scope) {
      const left = afterScopedRecheck(p.failing, failedAgain, fresh(p.failing));
      p.failing.splice(0, p.failing.length, ...left);
      probes = left.length ? `fail (${left.length})` : "pass";
    } else if (!freshLive.length) {
      probes = again.outcome;
      p.failing.splice(0, p.failing.length, ...again.failing);
      shed = again.shed ?? 0;
    }
    }
  }
  if (shed && !isUnresolved(probes) && !freshLive.length && (probes === "pass" || probes === PROBES_AWAITING_EVIDENCE || /^fail \(\d+\)$/.test(probes))) {
    probes = shedOutcome(shed);
    console.error(`Airlock: ${shed} ISA rows never ran (Bunker shed them after timeouts); the deploy is live but unverified, and nothing is rolled back.`);
  } else if (!shed && stage?.kind === "promoted" && stage.preexisting.length && p.failing.length && !freshLive.length && /^fail \(\d+\)$/.test(probes)) {
    onlyPreexisting = true;
    console.error(`Airlock: every failing row was already failing before this deploy (${stage.preexisting.join(", ")}), so nothing is rolled back.`);
  } else if (probes !== "pass" && !isUnresolved(probes) && stage?.kind === "promoted") {
    rolledBack = rollBack(stageDeps, { worker: secretsGate!.worker, failed: stage.versionId, previous: stage.previous, failing: freshLive.length ? freshLive : p.failing, why: probes });
    console.error(`Airlock: ${rolledBack.restored ? `rolled ${secretsGate!.worker} back to ${stage.previous.map((v) => v.version_id).join(", ")}` : `ROLLBACK FAILED; ${stage.versionId} is still live`}${rolledBack.recorded ? "" : " (the Replay event was refused, so no text went out)"}.`);
  }
}

// ISC-268, shadow: from Bunker's last network-denied measurement, how many of this ISA's
// assert rows the after-promotion run would leave out. It only reports: every row still ran above, and nothing here
// changes the exit code or the rollback (ISC-273).
let shadow: { localRows: number; assertRows: number; localMs: number; measuredAt: string; head: string | null } | null = null;
if (verb === "deploy" && realDeploy && existsSync(isaPath) && existsSync(bunker)) {
  try {
    const s = spawnSync("bun", [bunker, "locality", "--isa", isaPath, "--shadow"], { encoding: "utf8", timeout: 30_000 });
    shadow = s.status === 0 ? JSON.parse(`${s.stdout ?? ""}`.trim().split("\n").at(-1) || "null") : null;
    if (shadow) console.error(`Airlock: shadow (ISC-268) — ${shadow.localRows} of ${shadow.assertRows} assert rows passed with the network denied (measured ${shadow.measuredAt.slice(0, 10)}, ${Math.round(shadow.localMs / 1000)} s of row time); they would not run again after promotion. Nothing was skipped.`);
  } catch { shadow = null; }
}

// Every public HTML page shows a large link card on X and LinkedIn (og:image alone is not enough;
// X also needs twitter:card). Checked live, on each domain cloudflare.config.ts declares plus a
// sample of its deep pages from the sitemap, since a root can pass while deep pages draw no card;
// a host serving no HTML is skipped.
if (verb === "deploy") lap("ISA probes after");
let socialCard = "no domains";
const socialTool = resolve(LIFEOS_DIR, "TOOLS", "SocialCard.ts");
if (run.code === 0 && realDeploy && existsSync(CONFIG_PATH) && existsSync(socialTool)) {
  const s = spawnSync("bun", [socialTool, "--config", CONFIG_PATH], { encoding: "utf8", timeout: 240_000 });
  const out = `${s.stdout ?? ""}`.trim();
  // Exit 2 with no output is the one honest "nothing public to check" (the config names no domain or
  // route). Any other non-pass, a timeout or crash included, fails: an unrun check is not a pass.
  if (!(s.status === 2 && !out)) {
    socialCard = socialCardOutcome(s.status, s.signal);
    console.error(`Airlock: social card after deploy — ${socialCard}`);
    for (const l of out.split("\n")) if (l) console.error(`  ${l}`);
  }
}

// One ledger line per real deploy: the commit, the review, the probes and the version that
// went live, so a rollback is a lookup (`rg <worker> LIFEOS/MEMORY/STATE/deploys.jsonl`).
if (verb === "deploy") lap("social card");
let versionId: string | null = null;
let previous: string | null = null;
if (realDeploy) {
  const worker = secretsGate?.worker;
  if (stage) {
    // The test step knows both ends exactly; the deployment list's second entry is its own 0% stage.
    versionId = stage.versionId;
    previous = liveDeployment?.find((v) => v.percentage > 0)?.version_id ?? null;
  } else if (worker && run.code === 0) {
    // Not cfJson: its fail() would report a deploy that already succeeded as a failure.
    const r = spawnSync(cfBin()[0]!, [...cfBin().slice(1), "workers", "deployments", "list", "--worker", worker, "-q"], { env: childEnv, encoding: "utf8" });
    try {
      const d = JSON.parse((r.stdout ?? "").slice((r.stdout ?? "").search(/[[{]/))) as { deployments?: { versions: { version_id: string }[] }[] };
      versionId = d.deployments?.[0]?.versions?.[0]?.version_id ?? null;
      previous = d.deployments?.[1]?.versions?.[0]?.version_id ?? null;
    } catch {
      console.error("Airlock: could not read the new version id for the deploy ledger; the deploy itself succeeded.");
    }
  }
  const head = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout?.trim() || null;
  const dirty = (spawnSync("git", ["status", "--porcelain"], { encoding: "utf8" }).stdout ?? "").trim().length > 0;
  const entry = { ts: new Date().toISOString(), dir: process.cwd(), head, dirty, worker: worker ?? null, versionId, previousVersionId: previous, cfExit: run.code, review: reviewNote, reviewWaivers, releaseRecord: releaseRecordNote, probes, socialCard, observability, secretsLost, timings: phaseTimes, stage: { note: stageNote, versionId: stage?.versionId ?? null, test: stage?.test ?? null, direct: direct ?? null, rolledBack }, shadow };
  invariant(typeof entry.dir === "string" && entry.dir.length > 0 && Number.isInteger(entry.cfExit), "deploy ledger entry needs a dir and cf's exit code");
  invariant(Object.values(entry.reviewWaivers).every((v) => typeof v === "string" && v.trim().length > 0), "every review waiver in the deploy ledger carries its reason");
  const ledger = resolve(LIFEOS_DIR, "MEMORY", "STATE", "deploys.jsonl");
  mkdirSync(dirname(ledger), { recursive: true });
  appendFileSync(ledger, JSON.stringify(entry) + "\n");
  // The same deploy, in Replay (ISC-110) and as a Vigil notice, named for its worker rather than the folder it ran from.
  {
    const root = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).stdout?.trim() || process.cwd();
    const pi = args.indexOf("--project-name");
    const named = appNameFor(root, { worker, pagesProject: verb === "pages" && pi >= 0 ? args[pi + 1] : null });
    recordDeploy({ app: named.app, appFrom: named.from, version: readVersion(root).version, head, dirty, versionId, previousVersionId: previous, cfExit: run.code,
      review: reviewNote, releaseRecord: releaseRecordNote, probes, socialCard, secretsLost, dir: entry.dir });
  }

  // The estate-wide Ledger event (MEMORY/SYSTEMUPDATES/deploys.jsonl, LedgerSystem.md) for every
  // real deploy, success or failure, so no deploy depends on a hand-run record step. It never
  // changes the deploy's exit code; a failure here only warns.
  const ledgerTool = resolve(LIFEOS_DIR, "TOOLS", "LedgerDeployEvent.ts");
  if (existsSync(ledgerTool)) {
    const repo = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).stdout?.trim() || process.cwd();
    const pi = args.indexOf("--project-name");
    const pagesProject = verb === "pages" && pi >= 0 ? args[pi + 1] : undefined;
    const target = worker ? `worker:${worker}` : pagesProject ? `pages:${pagesProject}` : `worker:${basename(repo)}`;
    const ev = spawnSync("bun", [ledgerTool, "record", "--project", basename(repo), "--target", target, "--repo", repo, run.code === 0 ? "--ok" : "--fail", ...(versionId ? ["--note", `version ${versionId}`] : [])], { encoding: "utf8", timeout: 30_000 });
    if (ev.status !== 0) console.error(`Airlock: WARNING — the Ledger deploy event was not recorded (exit ${ev.status ?? ev.signal ?? "timeout"}). Record it by hand: bun ${ledgerTool} record --project ${basename(repo)} --target ${target}${run.code === 0 ? "" : " --fail"}`);
  }
}

if (verb === "deploy" && realDeploy) {
  lap("ledger");
  console.error(`Airlock: timings — ${Object.entries(phaseTimes).map(([k, v]) => `${k} ${v}s`).join(" · ")}`);
  const file = process.env.AIRLOCK_TIMINGS_FILE;
  if (file) { try { writeFileSync(file, JSON.stringify(phaseTimes)); } catch (e) { console.error(`Airlock: could not write timings to ${file}: ${(e as Error).message}`); } }
  // A deploy over its time budget says so and files itself, so a step that got slow is found the day it did
  // (ISC-262). It reports only: the deploy's exit code is never changed here.
  try {
    const slow = slowDeploy(phaseTimes, deployBudgetS(process.env.AIRLOCK_DEPLOY_BUDGET_S));
    if (slow) {
      const app = deployLifecycle?.worker ?? "unknown";
      const line = slowDeployLine(slow);
      console.error(`Airlock: ${line}`);
      writeEventOnce({ id: randomUUID(), source: "airlock", ts: new Date().toISOString(), kind: "infra", severity: "low", title: `Slow deploy: ${app}`, summary: line, ref: `slow-deploy:${app}`, url: null, privacy_class: "personal", dedup_key: `slow-deploy:${app}:${new Date().toISOString().slice(0, 10)}` });
    }
  } catch (e) { console.error(`Airlock: could not check the deploy's time budget: ${(e as Error).message}`); }
}

// The rows that drive a real page (Bunker ISC-255) live on the build lane, so the asserts above never run
// them. They are a report that never rolls a deploy back, so the deploy does not wait for them: after the deploy
// is recorded (never after a rollback) Airlock hands the app's ISA to the bunker-deploy-pages workflow and returns
// (Bunker ISC-260, Airlock ISC-78) so rendering does not delay deployment.
let pages = "not run";
if (run.code === 0 && realDeploy && !rolledBack && existsSync(isaPath) && existsSync(bunker)) {
  const dispatcher = resolve(LIFEOS_DIR, "WORKFLOWS", "engine", "dispatcher.ts");
  const e = spawnSync("bun", [dispatcher, "event", "airlock.deployed", "--input", JSON.stringify({ isa: resolve(isaPath), ...(secretsGate?.worker ? { worker: secretsGate.worker } : {}) })], { encoding: "utf8", timeout: 20_000, env: process.env as Record<string, string> });
  pages = e.status === 0 ? "queued (bunker-deploy-pages)" : `not queued (dispatcher ${e.status === null ? "timed out" : `exit ${e.status}`}); the daily page sweep still runs them`;
  console.error(`Airlock: page rows after deploy — ${pages}`);
}

if (stage?.kind === "refused") fail(`deploy stopped at the test step: ${stage.reason}`);
if (rolledBack?.restored) { markDeployOutcome("rolled-back"); fail(`ROLLED BACK: ${secretsGate!.worker} version ${stage!.versionId} failed its live probes (${probes}; rows above), so the previous version serves again. The rollback was recorded in Replay${rolledBack.recorded ? "" : " (REFUSED: the Replay event was not written)"}.`); }
if (stage?.kind === "promoted" && stage.triggers !== "applied") failLive(`DEPLOYED, BUT TRIGGERS DID NOT APPLY (${stage.triggers}): ${secretsGate!.worker} version ${stage.versionId} serves 100% on the routes, domains and crons it had before this deploy. Rerun \`Airlock.ts workers triggers deploy\` from this directory, or roll back: Airlock.ts workers deployments create --worker ${secretsGate!.worker} with ${previous ?? "the previous version"}.`);
const rollback = secretsGate ? ` Roll back: Airlock.ts workers deployments create --worker ${secretsGate.worker} with ${previous ?? "the previous version (workers deployments list)"}.` : "";
if (secretsLost.length) failLive(`DEPLOYED WITHOUT SECRETS: ${secretsGate!.worker} is live missing ${secretsLost.join(", ")}.${rollback}`);
if (onlyPreexisting) console.error(`Airlock: deployed. ISA rows ${stage?.kind === "promoted" ? stage.preexisting.join(", ") : ""} were already failing before this deploy and still fail; they are old backlog, not this change.`);
// Rows awaiting evidence leave a live deploy unverified (Airlock ISC-68). A failing row, an unfinished run,
// and a recheck that names no row still fail below.
else if (probes === PROBES_AWAITING_EVIDENCE) console.error("Airlock: deployed and live. ISA probes unverified: no row failed; manual or gated rows await evidence.");
else if (probes.startsWith("fail")) failLive(`DEPLOYED, BUT ISA PROBES FAILED OR DID NOT FINISH (${probes}; any failing rows are listed above). Rerun \`bun ${bunker} test --isa ${isaPath}\` to rule out a stale cache, then fix or roll back.${rollback}`);
if (socialCard.startsWith("fail")) failLive(`DEPLOYED, BUT THE SOCIAL CARD IS BROKEN OR UNCHECKED (listed above): X or LinkedIn may show no image. Fix the page head or image and redeploy, or rerun \`bun ${socialTool} --config ${CONFIG_PATH}\` if the check timed out.`);

// A delete counts only once the authority confirms it (deleteVerifyCall): a success exit from cf is not proof.
const verifyCall = run.code === 0 ? deleteVerifyCall(args) : null;
if (verifyCall) {
  const after = cfStep(verifyCall);
  const outcome = deleteOutcome(after.code, after.output, verifyTarget(verifyCall));
  if (outcome === "still-there") fail(`DELETE DID NOT TAKE: cf ${verifyCall.join(" ")} still returns the resource. It is live; do not record it as deleted.`);
  if (outcome === "unknown") { console.error(`Airlock: delete UNVERIFIED — cf ${verifyCall.join(" ")} neither returned the resource nor a not-found (exit ${after.code}): ${after.output.trim().slice(0, 300)}. Re-list it from Cloudflare before recording it as deleted.`); process.exit(3); }
  console.error(`Airlock: verified gone — cf ${verifyCall.join(" ")} answers not found.`);
}
markDeployOutcome(cfExitForCaller(run.code) === 0 ? "pass" : "failed");
process.exit(cfExitForCaller(run.code));
