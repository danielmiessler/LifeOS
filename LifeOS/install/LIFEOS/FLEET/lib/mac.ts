/**
 * Work only the principal's own machine can do, listed from the ledger and leased to a session there: queued walks,
 * off-limits holds covering only the repo's `macOnly` files, and units held by a `macLabels` label.
 */
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { posix } from "node:path";
import type { Runner } from "./act";
import { type Ledger, macClaimed, type MacKind, macPush, type PushHeld, type Unit } from "./ledger";
import type { RepoOrchestration } from "./orchestrate-config";
import { newRuling, offLimitsIn, releasedPaths } from "./triage";
import { walksQueued } from "./walk";

export const MAC_LEASE_MS = 4 * 60 * 60_000;
export const MAC_WAIT_TIMEOUT_EXIT = 3;
const WAIT_POLL_MS = 10_000;
const HOLD_LABEL = "hold label ";

export type MacItem = { key: string; kind: MacKind | "walk"; reason: string; files: string[]; runDir?: string; head?: string; base?: string };
export type MacBrief = Omit<MacItem, "kind"> & {
  kind: MacKind; lease: string; until: string; by: string; issueUrl: string; clone: string; finish: { pr: string; release: string };
  baseBranch?: string; branch?: string; patch?: string; changed?: string[]; prUrl?: string;
};
type Waits = { kind: MacKind; reason: string; files: string[]; reserve: string[]; push?: PushHeld; ref?: string };

export const isMacLabel = (label: string, repo: RepoOrchestration) => !!repo.macLabels?.some(m => m.toLowerCase() === label.toLowerCase());
const repoFor = (key: string, repos: RepoOrchestration[]) => repos.find(r => r.repo.toLowerCase() === key.split("#")[0]!.toLowerCase());
const find = async (ledger: Ledger, key: string) => (await ledger.list()).find(u => u.key.toLowerCase() === key.toLowerCase());

/** What a repair brief quotes from the unit. A refusal's held build stays out: it points into this machine's run folder. */
export const repairNotes = (unit: Unit) => ({
  answers: unit.answers,
  refusals: unit.refusals && Object.fromEntries(Object.entries(unit.refusals).map(([ref, { action, target, repo, reason, at, permit }]) =>
    [ref, { action, target, repo, reason, at, permit }])),
  note: unit.note, override: unit.triage.override, reason: unit.triage.reason,
});

function refusedPush(unit: Unit): { push: PushHeld; reason: string; ref?: string } | undefined {
  const refusals = Object.entries(unit.refusals ?? {}).filter(([, r]) => r.action === "push" && !r.permit && r.held);
  if (unit.state === "dispatched") {
    const runId = unit.attempts.at(-1)?.runId;
    const latest = refusals.filter(([, r]) => r.held!.runId === runId).sort(([, a], [, b]) => b.at - a.at)[0];
    return latest && { push: latest[1].held!, reason: latest[1].reason, ref: latest[0] };
  }
  if (!macPush(unit) || !unit.mac!.push) return;
  const push = unit.mac!.push;
  const refused = refusals.find(([, r]) => r.held!.runId === push.runId);
  return refused && { push, reason: refused[1].reason };
}

/** What `unit` waits on this machine for. Any known off-limits file outside `macOnly` leaves it with the principal. */
function waits(unit: Unit, repo: RepoOrchestration): Waits | undefined {
  const macOnly = new Set(repo.macOnly);
  const onlyMac = (files: string[]) => files.every(file => macOnly.has(posix.normalize(file)));
  const { release } = unit.triage;
  const released = release ? releasedPaths(unit.key, unit.answers, release.change) : [];
  const pushed = refusedPush(unit);
  const known = [
    ...release?.files ?? [], ...released, ...unit.triage.evidence?.files ?? [], ...unit.dependencyPr?.files ?? [],
    ...Object.values(unit.refusals ?? {}).flatMap(r => r.permit || r.moved ? [] : [...r.held?.files ?? [], ...r.held?.changed ?? []]),
    ...pushed ? [...pushed.push.files, ...pushed.push.changed] : [],
  ];
  if (!onlyMac(offLimitsIn(known, repo))) return;

  if (pushed) {
    const { push, reason, ref } = pushed;
    if (!push.files.length || !onlyMac(push.files)) return;
    const reserve = [...new Set([...unit.attempts.find(a => a.runId === push.runId)?.files ?? [], ...push.changed])];
    return { kind: "push", reason, files: push.files, reserve, push, ...(ref && { ref }) };
  }
  if (unit.state === "blocked" && unit.triage.verdict === "blocked" && release && !unit.triage.verifyPr && !newRuling(unit)) {
    const files = [...new Set([...release.files, ...released])];
    return onlyMac(files) ? { kind: "triage", reason: unit.triage.reason!, files, reserve: files } : undefined;
  }
  const reason = unit.note?.reason;
  if (unit.state === "held" && reason?.startsWith(HOLD_LABEL) && isMacLabel(reason.slice(HOLD_LABEL.length), repo)) {
    const files = unit.triage.evidence?.files ?? [];
    return { kind: "label", reason, files, reserve: files };
  }
}

/** Everything waiting that no session has claimed. */
export function macItems(units: Unit[], repos: RepoOrchestration[], now: number): MacItem[] {
  const walks = new Map(walksQueued(units).map(w => [w.unit.key, w.slot]));
  return units.flatMap((unit): MacItem[] => {
    const repo = repoFor(unit.key, repos);
    if (!repo) return [];
    if (walks.has(unit.key)) return walks.get(unit.key) ? [] : [{ key: unit.key, kind: "walk",
      reason: `deployed walk queued; claim it with fleet orchestrate walk-claim ${unit.key}`, files: unit.triage.evidence?.files ?? [] }];
    const found = macClaimed(unit, now) ? undefined : waits(unit, repo);
    if (!found) return [];
    const { kind, reason, files, push } = found;
    return [{ key: unit.key, kind, reason, files, ...(push && { runDir: push.runDir, head: push.head, base: push.base }) }];
  });
}

export async function claimMac(ledger: Ledger, repos: RepoOrchestration[], key: string,
  { by = hostname(), leaseMs = MAC_LEASE_MS }: { by?: string; leaseMs?: number } = {}): Promise<MacBrief> {
  const unit = await find(ledger, key);
  if (!unit) throw new Error(`No triage for ${key}`);
  if (unit.state === "walk-queued") throw new Error(`${unit.key} is a queued walk; claim it with fleet orchestrate walk-claim ${unit.key}`);
  if (macClaimed(unit, ledger.clock())) throw new Error(`${unit.key} is claimed by ${unit.mac!.by} until ${new Date(unit.mac!.until).toISOString()}`);
  const repo = repoFor(unit.key, repos);
  const found = repo && waits(unit, repo);
  if (!found) throw new Error(`${unit.key} is not waiting for the principal's machine`);
  const lease = `mac-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const claimed = await ledger.macClaim(unit.key, { kind: found.kind, files: found.reserve, lease, by, leaseMs, ...(found.ref && { ref: found.ref }) },
    current => !macClaimed(current, ledger.clock()) && waits(current, repo)?.kind === found.kind);
  if (!claimed) throw new Error(`${unit.key} changed before the claim; list mac-work again`);
  const [slug, number] = unit.key.split("#");
  const { push } = found;
  const command = `fleet orchestrate mac-finish ${unit.key} ${lease}`;
  return {
    key: unit.key, kind: found.kind, reason: found.reason, files: found.files, lease, until: new Date(claimed.mac!.until).toISOString(), by,
    issueUrl: `https://github.com/${slug}/issues/${number}`, clone: repo.clone,
    ...(push && { runDir: push.runDir, head: push.head, base: push.base, baseBranch: push.baseBranch, branch: push.branch, patch: push.patch, changed: push.changed }),
    ...(claimed.note?.prUrl && { prUrl: claimed.note.prUrl }),
    finish: { pr: `${command} --pr <url>`, release: `${command} --release "<reason>"` },
  };
}

export async function releaseMac(ledger: Ledger, key: string, lease: string, reason: string): Promise<Unit> {
  return ledger.macRelease((await find(ledger, key))?.key ?? key, lease, reason);
}

/** Ends a claim with the PR Fleet follows from here. Fleet never merges it while it touches an off-limits file. */
export async function finishMac(ledger: Ledger, repos: RepoOrchestration[], key: string, lease: string, prUrl: string, runner: Runner): Promise<{ ok: boolean; message: string }> {
  const unit = await find(ledger, key);
  const refuse = (why: string) => ({ ok: false, message: `${key}: ${why}` });
  if (!unit || !macClaimed(unit, ledger.clock()) || unit.mac!.lease !== lease) return refuse(`no live claim with lease ${lease}`);
  const repo = repoFor(unit.key, repos);
  const named = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/pull\/[1-9]\d*\/?$/.exec(prUrl);
  if (!repo || named?.[1]!.toLowerCase() !== repo.repo.toLowerCase()) return refuse(`${prUrl} is not a pull request of its repo`);
  const { adoptionGate, openPrFields, trackerOf } = await import("./orchestrator");
  const tracked = trackerOf(await ledger.list(), prUrl, unit.key);
  if (tracked) return refuse(`${prUrl} is already tracked as ${tracked.key} (${tracked.state})`);
  const pr = JSON.parse(await runner("gh", ["pr", "view", prUrl.replace(/\/$/, ""), "--json", `state,${openPrFields}`]));
  if (pr.state !== "OPEN" && pr.state !== "MERGED") return refuse(`${prUrl} is ${String(pr.state).toLowerCase()}`);
  if (pr.isCrossRepository) return refuse(`${prUrl} comes from a fork`);
  const { files, reason } = await adoptionGate(pr, repo, runner, pr.labels?.map((l: { name: string }) => l.name) ?? [], true);
  await ledger.macFinish(unit.key, lease, { prUrl: pr.url, head: pr.headRefOid, branch: pr.headRefName, files, principal: true, mac: true }, reason);
  return { ok: true, message: reason ? `${unit.key} held: ${reason}` : `${unit.key} follows ${pr.url}; the next pass tends it` };
}

/** Level-triggered: work already waiting returns at once. Null after `timeoutMs` with none. */
export async function waitMac(read: () => Promise<MacItem[]>, { timeoutMs, pollMs = WAIT_POLL_MS }: { timeoutMs?: number; pollMs?: number } = {}): Promise<MacItem[] | null> {
  const deadline = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs;
  for (;;) {
    const items = await read();
    if (items.length) return items;
    const left = deadline - Date.now();
    if (left <= 0) return null;
    await Bun.sleep(Math.min(pollMs, left));
  }
}
