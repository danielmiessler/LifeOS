/**
 * What a unit must clear at dispatch, before anything is built: nothing parked or refused
 * for the principal, no overlap with an open PR it cannot stack on, and every one-at-a-time slot it needs. The
 * orchestrator's dispatch (orchestrator.ts) calls these; GitHub is read through the injected runner.
 */
import { acquireSlot, checkOverlap, type Git, LONGEST_SLOT_MS, type OpenPr, readSlots, releaseSlot, type Slot } from "./gates";
import type { Unit } from "./ledger";
import type { OpenPrsFor } from "./open-prs";
import type { RepoOrchestration } from "./orchestrate-config";

export { type OpenPrsFor, openPrsVia } from "./open-prs";
/** The open PR a unit builds on: its URL, the branch a PR built on it targets, and the head commit to build from. */
export type StackOn = { prUrl: string; branch: string; sha: string };

export { heldForPrincipal } from "./refusal";

const samePr = (a: string | undefined, b: string | undefined) => a !== undefined && b !== undefined && a.replace(/\/$/, "").toLowerCase() === b.replace(/\/$/, "").toLowerCase();

/**
 * Compare the unit's expected files against every open PR. `reserved` contains in-flight units
 * that already hold one of those files; the unit passes them only by stacking on the one open Fleet PR it conflicts with.
 */
export async function overlapVerdict(unit: Unit, repo: RepoOrchestration, reserved: Unit[], o: { openPrs: OpenPrsFor; git?: Git }): Promise<{ go: true; stackOn?: StackOn } | { go: false; reason: string }> {
  const running = reserved.filter((u) => u.state !== "pr-open");
  if (running.length) return { go: false, reason: `a run in flight holds its files: ${running.map((u) => u.key).join(", ")}` };
  const overlap = await checkOverlap({ files: unit.triage.evidence?.files ?? [] }, { repoDir: repo.clone, base: "origin/main", openPrs: () => o.openPrs(repo), git: o.git });
  if (overlap.decision === "hold" || overlap.decision === "skip") return { go: false, reason: overlap.reason };
  const stackOn = overlap.decision === "stack" ? { prUrl: overlap.pr.url, branch: overlap.branch, sha: overlap.base } : undefined;
  const blocking = reserved.filter((u) => !samePr(u.attempts.at(-1)?.prUrl, stackOn?.prUrl));
  if (blocking.length) return { go: false, reason: `an open PR holds its files: ${blocking.map((u) => u.attempts.at(-1)?.prUrl ?? u.key).join(", ")}` };
  return { go: true, ...(stackOn && { stackOn }) };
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
