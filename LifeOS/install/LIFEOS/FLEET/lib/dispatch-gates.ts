/**
 * What a unit must clear at dispatch, before anything is built: nothing parked or refused
 * for the principal, no overlap with an open PR it cannot stack on, and every one-at-a-time slot it needs. The
 * orchestrator's dispatch (orchestrator.ts) calls these; GitHub is read through the injected runner.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Runner } from "./act";
import { acquireSlot, checkOverlap, type Git, LONGEST_SLOT_MS, readSlots, releaseSlot, type Slot } from "./gates";
import { carryFor } from "./carry";
import { currentPrUrl, type Unit } from "./ledger";
import { workerBuilds } from "./live-worker";
import type { OpenPrsFor } from "./open-prs";
import type { RepoOrchestration } from "./orchestrate-config";
import { parsePatch } from "./quality";

export { type OpenPrsFor, openPrsVia } from "./open-prs";
/** The open PR a unit builds on: its URL, the branch a PR built on it targets, and the head commit to build from. */
export type StackOn = { prUrl: string; branch: string; sha: string };

export { heldForPrincipal } from "./refusal";

const samePr = (a: string | undefined, b: string | undefined) => a !== undefined && b !== undefined && a.replace(/\/$/, "").toLowerCase() === b.replace(/\/$/, "").toLowerCase();

/**
 * The patch the unit's latest earlier attempt handed back, when that attempt reserved every file the unit now expects.
 * A candidate widened past those files (a batch) is not the change the patch describes.
 */
export function earlierPatch(unit: Unit, runDir: (runId: string) => string = workerBuilds().dir): string | undefined {
  const files = unit.triage.evidence?.files ?? [];
  for (const attempt of unit.attempts.slice(unit.attemptsAtTriage).reverse()) {
    // A repair or a stack is relative to another head, and a batch covers other issues.
    if (attempt.stackOn || attempt.prRepair || attempt.prDelta || attempt.batchKeys || attempt.verifySha) return undefined;
    const lane = attempt.route?.lane;
    if (!lane) continue;
    // A run that built on earlier runs' code hands back only its own step of the change.
    try { if (JSON.parse(readFileSync(join(runDir(attempt.runId), "orchestrator.json"), "utf8")).builtOn?.length) return undefined; } catch { /* no placement: one build */ }
    let patch: string;
    try { patch = readFileSync(join(runDir(attempt.runId), `${lane}-run.patch`), "utf8"); } catch { continue; }
    if (!patch.trim()) continue;
    return files.every((f) => attempt.files.includes(f)) ? patch : undefined;
  }
  return undefined;
}

/**
 * Overlap for one unit, against every open PR read live. A unit with a patch from an earlier attempt is judged by content:
 * `git merge-tree` against each PR head, so a clean merge is no hold and a PR that already carries the change skips the
 * unit. Without an applicable patch, a shared non-lockfile is the conflict. `reserved` are
 * the ledger's in-flight units that already hold one of its files; the unit passes them by stacking on the one open
 * Fleet PR it conflicts with, or when the overlap gate clears their PRs. `clearOf` names those PRs for the
 * ledger's reservation.
 */
export async function overlapVerdict(unit: Unit, repo: RepoOrchestration, reserved: Unit[], o: { openPrs: OpenPrsFor; git?: Git; runner?: Runner; runDir?: (runId: string) => string }): Promise<{ go: true; stackOn?: StackOn; clearOf?: string[] } | { go: false; reason: string }> {
  const running = reserved.filter((u) => u.state !== "pr-open");
  if (running.length) return { go: false, reason: `a run in flight holds its files: ${running.map((u) => u.key).join(", ")}` };
  // A later poll cannot add an issue to an already published batch.
  const published = repo.batching && unit.triage.batchable && reserved.find(u => u.triage.batchable);
  if (published) return { go: false, reason: `batchable work waits for ${currentPrUrl(published) ?? published.key} to merge` };
  const files = unit.triage.evidence?.files ?? [];
  const gate = { repoDir: repo.clone, base: "origin/main", openPrs: () => o.openPrs(repo), git: o.git, runner: o.runner };
  // A leader's patch describes only its own issue, not a joining batch member's change.
  const patch = unit.members ? undefined : earlierPatch(unit, o.runDir);
  // Without one patch to judge, every file the code it starts from touches counts as its own.
  const carried = patch === undefined ? carryFor(unit, o.runDir ?? workerBuilds().dir)?.patches ?? [] : [];
  const touched = [...new Set([...files, ...carried.flatMap(file => parsePatch(readFileSync(file)).map(f => f.path))])];
  const overlap = patch === undefined ? await checkOverlap({ files: touched }, gate)
    : await checkOverlap({ files, patch }, gate).catch((error: Error) => {
      if (!/does not apply/.test(error.message)) throw error;
      return checkOverlap({ files }, gate);
    });
  if (overlap.decision === "skip") return { go: false, reason: `skipped: ${overlap.pr.url} already carries this change` };
  if (overlap.decision === "hold") return { go: false, reason: overlap.reason };
  const stackOn = overlap.decision === "stack" ? { prUrl: overlap.pr.url, branch: overlap.branch, sha: overlap.base } : undefined;
  const clean = (u: Unit) => overlap.clean?.some((pr) => samePr(pr.url, currentPrUrl(u))) ?? false;
  const blocking = reserved.filter((u) => !samePr(currentPrUrl(u), stackOn?.prUrl) && !clean(u));
  if (blocking.length) return { go: false, reason: `an open PR holds its files: ${blocking.map((u) => currentPrUrl(u) ?? u.key).join(", ")}` };
  const clearOf = reserved.filter(clean).map((u) => currentPrUrl(u)!);
  return { go: true, ...(stackOn && { stackOn }), ...(clearOf.length && { clearOf }) };
}

// ── one-at-a-time slots, held for as long as the unit's run is building ─────────────────────────────────────

const OWNER = "fleet-unit:";
const ownerOf = (key: string) => `${OWNER}${key}`;

export function giveBack(slots: Slot[], key: string, path: string): void {
  for (const s of slots) releaseSlot(s.id, ownerOf(key), path);
}

/** Every slot the unit needs, or none of them: a slot held elsewhere is named, and the unit waits for it rather than sharing. */
export function takeSlots(key: string, names: string[], path: string, attempt?: number): { ok: true; slots: Slot[] } | { ok: false; heldBy: Slot } {
  const taken: Slot[] = [];
  for (const name of new Set(names)) {
    // The ledger ends the hold (releaseEnded); expiry is only the backstop for a coordinator that never polls again.
    const got = acquireSlot(name, { owner: ownerOf(key), ttlMs: LONGEST_SLOT_MS, pid: null, path, attempt });
    if (!got.ok) { giveBack(taken, key, path); return { ok: false, heldBy: got.heldBy }; }
    taken.push(got.slot);
  }
  return { ok: true, slots: taken };
}

/** Release the slots of every unit whose run stopped building: finished, abandoned, reconciled, or parked past its lease. */
export function releaseEnded(units: Unit[], now: number, path: string): Slot[] {
  const byOwner = new Map(units.map(u => [ownerOf(u.key), u]));
  const ended = readSlots(path).filter(s => {
    if (!s.owner.startsWith(OWNER)) return false;
    const unit = byOwner.get(s.owner);
    // Another pass can read the ledger between taking the slot and recording the placement.
    if (s.attempt !== undefined && (unit?.attempts.length ?? 0) < s.attempt) return false;
    if (unit?.state !== "dispatched") return true;
    return !!unit.parked?.length && unit.attempts.at(-1)!.leaseUntil <= now;
  });
  for (const s of ended) releaseSlot(s.id, s.owner, path);
  return ended;
}
