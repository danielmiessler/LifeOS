import type { Runner } from "./act";
import { loadOrchestrate } from "./orchestrate-config";
import { policyId, readDeploy, walkCurrent, type Walk } from "./close-proof";
import { acquireSlot, liveSlots, readSlots, releaseSlot } from "./gates";
import type { Ledger, Unit } from "./ledger";

const owner = (u: Unit) => `fleet-walk:${u.key}:${u.deploy!.id}`;

function settings(u: Unit) {
  const { hostedLane: lane, walkWrites } = u.triage.evidence!.verifyPlan!.close!;
  const instructions = walkWrites
    ? `Write only to HTTPS staging hosts ${JSON.stringify(walkWrites.stagingHosts)}. The forbidden hosts and path prefixes are ${JSON.stringify(walkWrites.forbidden)}. Never write there or to subdomains of forbidden hosts. Check before each action. Report every non-GET destination in writeUrls. Stop if uncertain.`
    : "Read only. Do not make any non-GET writes. Stop if an action could write.";
  return { lane, readOnly: !walkWrites, walkWrites, instructions };
}

function currentRepo(u: Unit) {
  const repo = loadOrchestrate().repos.find(r => r.repo.toLowerCase() === u.key.split("#")[0]!.toLowerCase());
  if (!repo?.proof || policyId(repo.proof) !== u.triage.evidence!.verifyPlan!.close!.policyId)
    throw new Error("Proof settings missing or changed");
  return repo;
}

export function walkQueue(units: Unit[]) {
  const active = liveSlots(readSlots(), Date.now()).find(s => s.name === "chrome");
  return units.filter(u => u.state === "walk-queued" && !u.parked?.length).map(u => ({
    key: u.key, ...settings(u), browser: "Interceptor", pr: u.triage.verifyPr,
    merge: u.deploy!.fix, checks: u.deploy!.checks, slot: active?.owner === owner(u) ? active.id : undefined,
  }));
}

/** The supervisor claims the slot before touching Chrome. No box or browser is launched here. */
export async function claimWalk(ledger: Ledger, key: string, runner: Runner) {
  const u = await ledger.get(key);
  if (u?.state !== "walk-queued" || u.parked?.length) throw new Error("No deployed walk waiting for this unit");
  const plan = u.triage.evidence!.verifyPlan!;
  const { repo, clone } = currentRepo(u);
  const main = (await runner("gh", ["api", `repos/${repo}/git/ref/heads/main`, "--jq", ".object.sha"])).trim();
  if (!await walkCurrent(plan.close!, { main, clone }, runner, repo)) throw new Error("Walk no longer covers the fix on main");
  const result = await readDeploy(repo, plan.close!, runner, { main, clone }, u.deploy);
  if (typeof result === "string") throw new Error(result);
  const got = acquireSlot("chrome", { owner: owner(u), pid: null, ttlMs: 30 * 60_000 });
  if (!got.ok) throw new Error(`Chrome held by ${got.heldBy.owner} until ${got.heldBy.expiresAt}`);
  return { ...got.slot, ...settings(u) };
}

export async function finishWalk(ledger: Ledger, key: string, slotId: string, record?: Walk) {
  const slot = liveSlots(readSlots(), Date.now()).find(s => s.id === slotId && s.name === "chrome");
  if (!slot?.owner.startsWith(`fleet-walk:${key}:`)) throw new Error("No active Chrome slot for this walk");
  try {
    if (record !== undefined) {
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
