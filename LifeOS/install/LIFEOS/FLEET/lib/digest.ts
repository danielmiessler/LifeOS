/**
 * The run digest, written from the ledger alone: units merged in the last day, and every unit standing parked
 * (with its question), blocked (with what was tried), held out of the merge queue (with its queue entries), waiting on a walk the walker could not do read-only, escalated, or
 * stalled on one PR hold (with its reason and age), every second look that could not run, each deployable area no deployment target maps to (once, with
 * its units) and every question Fleet closed itself in the last day. Each line names the unit key and quotes only ledger fields, so any line can be checked against the ledger.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { currentPrUrl, notVisibleWalk, stalledPr, type Unit } from "./ledger";
import { macItems } from "./mac";
import type { RepoOrchestration } from "./orchestrate-config";
import { lifeosDir } from "./roster";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const localDate = (at: Date) => `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;

export const digestDir = (env: NodeJS.ProcessEnv = process.env) => env.FLEET_DIGEST_DIR ?? join(lifeosDir(env), "MEMORY", "STATE", "fleet", "digests");
export const digestPath = (dir: string, now: Date) => join(dir, `digest-${localDate(now)}.md`);

export const mergedPr = (unit: Unit) => unit.note?.prUrl ?? unit.attempts.findLast(a => a.prUrl)?.prUrl;
export const blockedAttempt = (unit: Unit) => unit.note?.attempt ?? unit.triage.attempt;
export const blockedReason = (unit: Unit) => unit.note?.reason ?? unit.triage.reason ?? "";
/** How long a hold has stood, in hours and minutes. */
export const heldFor = (ms: number) => `${Math.floor(ms / HOUR_MS)}h ${String(Math.floor(ms % HOUR_MS / 60_000)).padStart(2, "0")}m`;

/** Questions Fleet closed itself in the day before `now`, each with why. */
const closedQuestions = (units: Unit[], now: number) => units.flatMap(u =>
  (u.withdrawn ?? []).filter(w => w.at > now - DAY_MS).map(w => ({ key: u.key, ...w })));

export function digest(units: Unit[], now: number, repos: RepoOrchestration[] = []): string {
  const since = now - DAY_MS;
  const section = (title: string, lines: string[]) => [`## ${title}`, ...(lines.length ? lines : ["- none"]), ""];
  const merged = units.filter(u => u.state === "merged" && u.changedAt > since)
    .map(u => `- ${u.key} merged${mergedPr(u) ? ` ${mergedPr(u)}` : ""}`);
  // A unit waits for the principal when its run parked on a question, and whenever the ledger holds a park on it (a
  // question asked on the issue, a refused action), whatever its state.
  const parked = units.flatMap(u => {
    const parks = (u.parked ?? []).map(p => `- ${u.key} ${p.kind === "question" ? `asks (${p.ref})` : `refused (${p.ref.slice(0, 12)})`}: ${oneLine(p.reason)}${p.returned ? ` [returned by the principal's machine: ${oneLine(p.returned)}]` : ""}`);
    const runAsked = u.state === "parked" && !u.parked?.some(p => p.kind === "question" && oneLine(p.reason) === oneLine(u.note?.question ?? ""));
    return runAsked ? [`- ${u.key} asks: ${oneLine(u.note?.question ?? "")}`, ...parks] : parks;
  });
  const blocked = units.filter(u => u.state === "blocked").map(u => {
    const attempt = blockedAttempt(u);
    return `- ${u.key} ${oneLine(blockedReason(u))}${attempt ? ` (tried \`${oneLine(attempt.command)}\`)` : ""}`;
  });
  const queueHeld = units.flatMap(u => {
    const hold = u.state === "pr-open" ? u.prQueueHold : undefined;
    return hold ? [`- ${u.key} ${hold.prUrl} held after ${hold.count} queue ${hold.count === 1 ? "entry" : "entries"}: ${oneLine(hold.reason)}`] : [];
  });
  const needsWalk = units.filter(u => notVisibleWalk(u) && !u.notVisible!.accepted)
    .map(u => `- ${u.key} ${u.triage.verifyPr}: ${oneLine(u.notVisible!.reason)}`);
  const escalated = units.filter(u => u.state === "escalated").map(u => `- ${u.key} ${oneLine(u.note?.reason ?? "")}`);
  for (const u of units) if (u.state === "pr-open" && u.prStall?.escalation)
    escalated.push(`- ${u.key} ${oneLine(u.prStall.escalation)}`);
  const monitoring = units.filter(u => u.state === "pr-open" && u.prStall?.waiting)
    .map(u => `- ${u.key} ${currentPrUrl(u)} resumes when its hold clears or its head changes (at ${u.prStall!.head.slice(0, 12)})`);
  const stalled = units.filter(stalledPr).map(u => {
    const stall = u.prStalled!;
    return `- ${u.key} ${oneLine(stall.reason)} (held ${heldFor(now - stall.since)} at ${stall.head.slice(0, 12)})`;
  });
  const looks = units.filter(u => u.secondLook?.verdict === "unavailable" && u.secondLook.at > since)
    .map(u => `- ${u.key} second look could not run${u.secondLookJob ? ` on ${u.secondLookJob.prUrl}` : ""}: ${oneLine(u.secondLook!.reason ?? "no reason recorded")}`);
  const closed = closedQuestions(units, now).map(q => `- ${q.key} closed (${q.ref}): ${oneLine(q.why)}`);
  const unhosted = new Map<string, { area: string; keys: string[] }>();
  for (const u of units) {
    if (["merged", "closed", "skipped"].includes(u.state)) continue;
    for (const area of u.triage.evidence?.verifyPlan?.close?.unhostedAreas ?? []) {
      const at = `${u.key.split("#")[0]!.toLowerCase()} ${area}`;
      unhosted.set(at, { area, keys: [...unhosted.get(at)?.keys ?? [], u.key] });
    }
  }
  const areas = [...unhosted.values()].map(a => `- deployable area ${a.area} has no production host configured (${a.keys.join(", ")})`);
  const configured = repos.filter(r => r.macOnly?.length || r.macLabels?.length);
  const mac = configured.length ? macItems(units, configured, now) : [];
  return [
    `# Fleet digest ${localDate(new Date(now))}`, "",
    ...section(`Merged since ${new Date(since).toISOString()}`, merged),
    ...section("Parked", parked),
    ...configured.length ? section(`Waiting for the principal's machine (${mac.length} unclaimed)`,
      mac.map(i => `- ${i.key} ${i.kind}: ${oneLine(i.reason)}${i.files.length ? ` (${i.files.join(", ")})` : ""}`)) : [],
    ...section("Blocked", blocked),
    ...section("Held out of the merge queue", queueHeld),
    ...section("Needs a walk with write access or seeded data", needsWalk),
    ...section("Escalated", escalated),
    ...section("PRs under monitoring", monitoring),
    ...section("Stalled", stalled),
    ...section("Second looks that could not run", looks),
    ...section("Deployable areas with no production host", areas),
    ...section("Questions closed by Fleet", closed),
  ].join("\n");
}

/** Due once a day: from the configured local time until that day's digest exists. */
export function digestDue(digestAt: string, dir: string, now: Date): boolean {
  const [hours, minutes] = digestAt.split(":").map(Number) as [number, number];
  return now.getHours() * 60 + now.getMinutes() >= hours * 60 + minutes && !existsSync(digestPath(dir, now));
}

export function writeDigest(units: Unit[], dir: string, now: Date, repos?: RepoOrchestration[]): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = digestPath(dir, now);
  writeFileSync(path, digest(units, now.getTime(), repos), { mode: 0o600 });
  return path;
}
