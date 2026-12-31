import type { Runner } from "./act";
import { loadOrchestrate, type RepoOrchestration } from "./orchestrate-config";
import { DEPLOY_HOLD_LIMIT, PRINCIPAL_MACHINE, WALK_SLOT_MS, deployWalkLane, fixGone, lastTouch, pinLabel, policyId, proofPin, readDeploy, validWalkRecord, walkCurrent, walkTimeout, walkTool, writeViolation, type Walk } from "./close-proof";
import { acquireSlot, liveSlots, questionId, readSlots, releaseSlot, type Slot } from "./gates";
import { notVisibleWalk, walkQuestion, type Ledger, type Unit } from "./ledger";
import { idleSeconds } from "./probe";
import { runCommand, type Ran } from "./question-commands";

const owner = (u: Unit) => `fleet-walk:${u.key}:${u.deploy!.id}`;

/** Where a queued walk runs and what it is labelled. A deployment walk always runs on the principal machine. */
export function walkHost(u: Unit) {
  const close = u.triage.evidence!.verifyPlan!.close!;
  const byWalk = u.deploy?.byWalk;
  return byWalk ? { proofHost: PRINCIPAL_MACHINE, tool: byWalk } : { proofHost: close.proofHost, tool: close.tool };
}

function settings(u: Unit) {
  const close = u.triage.evidence!.verifyPlan!.close!, { walkWrites } = close;
  const confirm = u.deploy?.byWalk
    ? `No deployment check confirmed ${pinLabel(close)}. Confirm the deployed production app serves this fix at commit ${proofPin(close)}, and report passed only if it does. `
    : "";
  const instructions = confirm + (walkWrites
    ? `Write only to HTTPS staging hosts ${JSON.stringify(walkWrites.stagingHosts)}. The forbidden hosts and path prefixes are ${JSON.stringify(walkWrites.forbidden)}. Never write there or to subdomains of forbidden hosts. ${walkWrites.appWrites?.length
      ? `The app may post to ${JSON.stringify(walkWrites.appWrites)} by itself, or under one ending in a slash: list it in writeUrls and never send it yourself. ` : ""}Check before each action. Report every non-GET destination in writeUrls. Stop if uncertain.`
    : "Read only. Do not make any non-GET writes. Stop if an action could write.");
  return { ...walkHost(u), pin: proofPin(close), readOnly: !walkWrites, walkWrites, instructions };
}

/**
 * After the hold limit, or at once when no deployment target maps to the merge, confirm the deployment with a walk on the
 * principal-machine lane instead of asking the principal. Says what was queued, or nothing when no principal-machine lane
 * is configured or the plan holds itself.
 */
export async function queueDeployWalk(ledger: Ledger, u: Unit, repo: RepoOrchestration): Promise<string | undefined> {
  const close = u.triage.evidence?.verifyPlan?.close;
  if (!deployWalkLane(close, repo.proof)) return;
  if (u.parked?.some(p => p.ref !== u.deployPrompt?.ref)) return "Deployment walk waits until the principal's open question is answered";
  const tool = walkTool(repo.proof);
  await ledger.deployWalk(u.key, tool);
  const why = close!.untargeted ? `No deployment target maps to ${close!.fix}.` : `Deployment of ${close!.fix} unconfirmed after ${DEPLOY_HOLD_LIMIT} holds.`;
  return `${why} ${tool} walk queued on ${PRINCIPAL_MACHINE} to confirm the deployed app serves it`;
}

function currentRepo(u: Unit) {
  const repo = loadOrchestrate().repos.find(r => r.repo.toLowerCase() === u.key.split("#")[0]!.toLowerCase());
  if (!repo?.proof || policyId(repo.proof) !== u.triage.evidence!.verifyPlan!.close!.policyId)
    throw new Error("Proof settings missing or changed");
  return repo;
}

const heldSlot = () => liveSlots(readSlots(), Date.now()).find(s => s.name === "chrome");

/** The walks waiting to be done, each with the Chrome slot a walker holds for it. */
export function walksQueued(units: Unit[]) {
  const active = heldSlot();
  return units.filter(u => u.state === "walk-queued" && !u.parked?.length)
    .map(unit => ({ unit, slot: active?.owner === owner(unit) ? active.id : undefined }));
}

export function walkQueue(units: Unit[]) {
  return walksQueued(units).map(({ unit: u, slot }) => ({
    key: u.key, ...settings(u), pr: u.triage.verifyPr,
    merge: u.deploy!.fix, checks: u.deploy!.checks, slot,
  }));
}

export const mainSha = async (repo: string, runner: Runner) =>
  (await runner("gh", ["api", `repos/${repo}/git/ref/heads/main`, "--jq", ".object.sha"])).trim();

/** Drop the unit's proof so the next poll triages it again at current main. */
export async function reverify(unit: Unit, ledger: Ledger) {
  const { at: _at, verdict, ...plan } = unit.triage;
  await ledger.triage(unit.key, verdict, { ...plan, evidence: { ...plan.evidence!, verifyPlan: undefined, verifySource: undefined } });
}

/**
 * Main changed the fix's production paths after the proof's pin. A walk unit is pinned to `main` and waits for a
 * deployment that contains main and a walk there. A test-proof unit is triaged again, so its fail-before check runs at
 * current main. A merge that left main or was reverted blocks the unit. Throws when that cannot be told. Says what happened.
 */
export async function repin(ledger: Ledger, u: Unit, { repo, clone }: Pick<RepoOrchestration, "repo" | "clone">, runner: Runner, main: string) {
  const { at: _at, verdict, ...triage } = u.triage;
  const plan = triage.evidence!.verifyPlan!, close = plan.close!;
  const gone = await fixGone(close, { clone, main }, runner, repo);
  if (gone) {
    await ledger.reconcile(u.key, "blocked", { reason: gone, attempt: {
      command: `git -C ${clone} merge-base --is-ancestor ${close.fix} ${main} && git -C ${clone} diff --quiet ${close.fix}^1 ${main}`, output: gone } });
    return gone;
  }
  const moved = `Main changed the fix's production paths after ${plan.sha}`;
  if (close.need !== "hosted-walk") {
    await reverify(u, ledger);
    return `${moved}. Queued for the fail-before check at current main`;
  }
  const pin = await lastTouch(close, { clone, main }, runner);
  await ledger.triage(u.key, verdict, { ...triage, evidence: { ...triage.evidence!, verifyPlan: { ...plan, sha: main, close: { ...close, pin } } } });
  return `${moved}. Walk re-pinned to main ${pin}. It runs again once the deployment is confirmed`;
}

type Claimed = { slot: Slot & ReturnType<typeof settings> } | { moved: string };

/**
 * Claims the slot before anything touches the browser. A walk that cannot be claimed leaves the queue: re-pinned or
 * blocked when main changed the fix's paths, otherwise held for fresh triage. Only a busy slot leaves it queued.
 */
async function claim(ledger: Ledger, u: Unit, runner: Runner): Promise<Claimed> {
  try {
    const cfg = currentRepo(u), { repo, clone } = cfg, plan = u.triage.evidence!.verifyPlan!;
    const main = await mainSha(repo, runner);
    if (!await walkCurrent(plan.close!, { main, clone }, runner, repo)) return { moved: await repin(ledger, u, cfg, runner, main) };
    const result = await readDeploy(repo, plan.close!, runner, { main, clone }, u.deploy);
    if (typeof result === "string") throw new Error(result);
  } catch (error) {
    const reason = `Walk held: ${error instanceof Error ? error.message : String(error)}`;
    await ledger.reconcile(u.key, "held", { reason });
    return { moved: reason };
  }
  const got = acquireSlot("chrome", { owner: owner(u), pid: null, ttlMs: WALK_SLOT_MS });
  if (!got.ok) throw new Error(`Chrome held by ${got.heldBy.owner} until ${got.heldBy.expiresAt}`);
  return { slot: { ...got.slot, ...settings(u) } };
}

export async function claimWalk(ledger: Ledger, key: string, runner: Runner) {
  const u = await ledger.get(key);
  if (u?.state !== "walk-queued" || u.parked?.length) throw new Error("No deployed walk waiting for this unit");
  const claimed = await claim(ledger, u, runner);
  if ("moved" in claimed) throw new Error(claimed.moved);
  return claimed.slot;
}

/** Records a walk, or with `notVisibleReason` releases it as one the walker could not show read-only. Either way frees the slot. */
export async function finishWalk(ledger: Ledger, key: string, slotId: string, record?: Walk, notVisibleReason?: string) {
  const slot = liveSlots(readSlots(), Date.now()).find(s => s.id === slotId && s.name === "chrome");
  if (!slot?.owner.startsWith(`fleet-walk:${key}:`)) throw new Error("No active Chrome slot for this walk");
  try {
    if (notVisibleReason !== undefined) {
      const u = await ledger.get(key);
      if (!u?.deploy || slot.owner !== owner(u)) throw new Error("Walk deployment changed");
      await ledger.walkNotVisible(key, u.deploy.id, slotId, notVisibleReason.replace(/\s+/g, " ").trim());
    } else if (record !== undefined) {
      const u = await ledger.get(key);
      if (!u?.deploy || slot.owner !== owner(u)) throw new Error("Walk deployment changed");
      try { currentRepo(u); }
      catch (error) {
        if (record?.nonGetWrites || record?.writeUrls?.length)
          await ledger.flagWalk(key, u.deploy.id, slotId);
        throw error;
      }
      await ledger.recordWalk(key, u.deploy.id, slotId, record);
    }
  } finally { releaseSlot(slotId, slot.owner); }
}

/** Exit codes a walk command uses to say it could not run rather than that it failed. */
const WALK_EXIT = { busy: 75, signIn: 3, toolUnavailable: 4 } as const;
const WALK_FAILURE_LIMIT = 3;

export type WalkSpawn = (argv: string[], input: string, timeoutMs: number) => Promise<Ran>;
export type WalkDeps = {
  runner: Runner;
  /** Posts the question on the issue once it is parked in the ledger. */
  ask: (question: string) => Promise<unknown>;
  spawn?: WalkSpawn;
  idle?: () => number | null;
};

/** The walk question still waiting on the principal, as it was asked. Each pass re-reads the reply, whether or not a walk runs. */
export function openWalkQuestion(u: Unit) {
  return u.state === "walk-queued" ? u.parked?.find(p => p.walk)?.reason : undefined;
}

/** A walk that could not run: ask the principal once under `park`, otherwise leave closure manual. */
async function cannotRun(ledger: Ledger, u: Unit, repo: RepoOrchestration, d: WalkDeps, why: string) {
  if ((repo.proof!.unavailable ?? "manual") === "park" && !Object.values(u.answers ?? {}).some(a => a.walk)) {
    const asked = u.parked?.find(p => p.walk)?.reason;
    const question = asked ?? walkQuestion(u.key, walkTool(repo.proof));
    if (!asked) await ledger.askWalk(u.key, questionId(question), question);
    await d.ask(question);
    return `${why}. Asked the principal: ${questionId(question)}`;
  }
  const reason = `${why}. Close manually.`;
  await ledger.escalate(u.key, reason);
  return reason;
}

/**
 * Runs the repo's walk command for a deployed walk on the principal machine: argv with no shell, the walk on stdin as
 * JSON, one `Walk` record on stdout. Says what happened, or nothing when this unit has no walk to run here. `next`
 * says the unit left the queue without a walk, so the pass can try the next one.
 */
export async function runWalk(ledger: Ledger, u: Unit, repo: RepoOrchestration, d: WalkDeps): Promise<{ what: string; next?: true } | undefined> {
  const close = u.triage.evidence?.verifyPlan?.close;
  const cfg = repo.proof?.hostedWalk;
  if (u.state !== "walk-queued" || u.parked?.length || !close || (close.need !== "hosted-walk" && !u.deploy?.byWalk) ||
      walkHost(u).proofHost !== PRINCIPAL_MACHINE || !cfg?.command || notVisibleWalk(u))
    return;
  const tool = walkTool(repo.proof);
  if (cfg.minIdleSec) {
    const idle = (d.idle ?? idleSeconds)();
    if (idle === null) return { what: `${tool} walk held: input idle time cannot be measured on this machine` };
    if (idle < cfg.minIdleSec) return { what: `${tool} walk waits: input idle ${idle}s of ${cfg.minIdleSec}s` };
  }
  const held = heldSlot();
  if (held) return { what: `${tool} walk waits: the browser slot is held by ${held.owner} until ${held.expiresAt}` };
  const claimed = await claim(ledger, u, d.runner);
  if ("moved" in claimed) return { what: claimed.moved, next: true };
  const { slot } = claimed;
  const timeout = walkTimeout(cfg);
  const input = {
    version: 1, key: u.key, issueUrl: `https://github.com/${u.key.split("#")[0]}/issues/${u.key.split("#")[1]}`,
    prUrl: u.triage.verifyPr, merge: u.deploy!.fix, pin: slot.pin, checks: u.deploy!.checks, ...(u.deploy!.byWalk && { confirmDeploy: true }), doneCheck: u.triage.evidence!.doneCheck,
    readOnly: slot.readOnly, walkWrites: slot.walkWrites ?? null, signIn: cfg.signIn ?? "none", instructions: slot.instructions,
  };
  let ran: Ran;
  try { ran = await (d.spawn ?? runCommand)(cfg.command, JSON.stringify(input) + "\n", timeout); }
  catch (error) { ran = { ok: false, reason: error instanceof Error ? error.message : String(error) }; }
  if (ran.ok) {
    let record: Walk | undefined;
    try {
      const parsed = ran.stdout && !ran.stdout.includes("\n") ? JSON.parse(ran.stdout) : undefined;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) record = parsed;
    } catch { record = undefined; }
    if (record && (writeViolation(record, close.walkWrites) || validWalkRecord(record, close.walkWrites))) {
      await finishWalk(ledger, u.key, slot.id, record);
      return { what: record.passed ? `${tool} walk ${slot.id} passed with HTTP ${record.status}` : `${tool} walk ${slot.id} found the bug still present` };
    }
    ran = { ok: false, reason: "printed no valid walk record" };
  }
  // The slot may have lapsed while the command ran. The outcome still counts.
  releaseSlot(slot.id, slot.owner);
  if (ran.code === WALK_EXIT.busy) return { what: `${tool} walk tool busy; the walk stays queued` };
  if (ran.code === WALK_EXIT.signIn || ran.code === WALK_EXIT.toolUnavailable)
    return { what: await cannotRun(ledger, u, repo, d, `${tool} walk could not run: ${ran.code === WALK_EXIT.signIn ? "sign-in needed" : `${tool} unavailable`}`) };
  const failed = await ledger.walkFailed(u.key, u.deploy!.id, ran.reason);
  const why = `${tool} walk failed (${failed.walkFailures} of ${WALK_FAILURE_LIMIT}): ${ran.reason}`;
  return { what: failed.walkFailures! >= WALK_FAILURE_LIMIT ? await cannotRun(ledger, failed, repo, d, why) : why };
}
