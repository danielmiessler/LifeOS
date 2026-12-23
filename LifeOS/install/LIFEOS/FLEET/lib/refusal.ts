import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { attribute } from "../../TOOLS/AgentComment";
import type { Operation } from "./act";
import { Ledger, ledgerFile, type PushHeld, type Unit } from "./ledger";

const url = (value: unknown) => String(value).replace(/\/$/, "").toLowerCase();
const numbered = (value: unknown) => /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:issues|pull)\/([1-9]\d*)\/?$/i.exec(String(value));
/** An issue and its PR share one comment thread, so /issues/31 and /pull/31 are the same place to comment. */
const thread = (value: unknown) => { const m = numbered(value); return m ? `${m[1]!.toLowerCase()}#${m[2]}` : url(value); };

/**
 * One id for an action however it is reached: the same push, PR, reply, merge or comment from any worker, session or
 * tool hashes the same. Local paths (the worktree) are left out because they differ per machine.
 */
export function fingerprint(op: Operation): string {
  // Callers may park the request before act adds the publication header.
  const body = "body" in op && typeof op.body === "string" && op.body.trim() ? attribute(op.body) : undefined;
  const parts: unknown[] = op.action === "push" ? [op.repo.toLowerCase(), op.branch, ...op.offLimits ? [[...op.offLimits.files].sort(), op.offLimits.change] : []]
    : op.action === "open-pr" ? [op.repo.toLowerCase(), op.branch, op.base, op.title, op.body]
    : op.action === "open-issue" ? [op.repo.toLowerCase(), op.threadId, op.title, op.body]
    : op.action === "answer-review" ? [url(op.prUrl), op.threadId, op.body]
    : op.action === "request-review" ? [url(op.prUrl), op.reviewers.map(login => login.trim().toLowerCase()).sort()]
    : op.action === "merge" ? (op.dequeue ? [url(op.prUrl), "dequeue"] : [url(op.prUrl)])
    : op.action === "rerun" ? [url(op.prUrl), op.runId]
    : op.action === "close" ? [thread(op.issueUrl)]
    : op.action === "comment" ? [thread(op.issueUrl), body]
    : [];
  return createHash("sha256").update(JSON.stringify([op.action, ...parts])).digest("hex");
}

/** What the principal names when they say yes to this action: the PR or issue number, or the branch. */
export function actionTarget(op: Operation): string {
  if (op.action === "open-issue") return op.threadId ?? op.title;
  if (op.action === "push" || op.action === "open-pr") return op.branch;
  const target = "issueUrl" in op ? op.issueUrl : op.prUrl;
  const m = numbered(target);
  return m ? `#${m[2]}` : String(target);
}

/** The owner/name the action is on, which the principal's yes must name too. */
export function actionRepo(op: Operation): string | undefined {
  if (op.action === "push" || op.action === "open-pr" || op.action === "open-issue") return op.repo;
  return numbered("issueUrl" in op ? op.issueUrl : op.prUrl)?.[1];
}

/** Every action `op` performs: opening a PR also pushes its head, so a refused push stops it too. */
export function sideEffects(op: Operation): Operation[] {
  return op.action === "open-pr" ? [op, { action: "push", repo: op.repo, worktree: op.worktree, branch: op.branch }] : [op];
}

/** The refusal still standing against this action or any side effect of it. Reads only: a missing ledger means nothing was ever refused. */
export async function standingRefusal(op: Operation, path = ledgerFile()) {
  if (!existsSync(path)) return null;
  const ledger = new Ledger(path);
  for (const effect of sideEffects(op)) {
    const found = await ledger.refusal(fingerprint(effect), effect.action === "push" ? effect : undefined);
    if (found) return found;
  }
  return null;
}

/** Record that `op` was refused for unit `key`: the unit parks, and act refuses the action for everyone until a permit. */
export async function recordRefusal(ledger: Ledger, key: string, op: Operation, reason: string, held?: PushHeld): Promise<string> {
  const fp = fingerprint(op), repo = actionRepo(op);
  await ledger.refuse(key, { fingerprint: fp, action: op.action, target: actionTarget(op), ...(repo && { repo }), reason, ...(held && { held }) });
  return fp;
}

/** Why the unit waits for the principal, or null: a park (question or refusal), or a refusal no permit has lifted. */
export function heldForPrincipal(unit: Unit): string | null {
  const park = unit.parked?.[0];
  if (park) return `parked on a ${park.kind}: ${park.reason}`;
  const refused = Object.values(unit.refusals ?? {}).find((r) => !r.permit && !r.moved);
  return refused ? `refused ${refused.action}: ${refused.reason}` : null;
}

/** The ledger unit an action belongs to: the one it names, else the issue it comments on, else the unit whose PR it acts on. */
export function unitOf(op: Operation, units: Unit[]): Unit | undefined {
  if (op.unit) return units.find((u) => u.key.toLowerCase() === op.unit!.toLowerCase());
  if (op.action === "comment" || op.action === "close") return units.find((u) => u.key.toLowerCase() === thread(op.issueUrl));
  if (op.action === "merge" || op.action === "rerun" || op.action === "answer-review" || op.action === "request-review") {
    const pr = url(op.prUrl);
    return units.find(u => url(u.dependencyPr?.prUrl) === pr || u.attempts.some(a => a.prUrl && url(a.prUrl) === pr));
  }
  return undefined;
}
