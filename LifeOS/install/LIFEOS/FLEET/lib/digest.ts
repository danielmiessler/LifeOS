/**
 * The run digest, written from the ledger alone: units merged in the last day, and every unit standing parked
 * (with its question), blocked (with what was tried) or escalated. Each line names the unit key and quotes only ledger
 * fields, so any line can be checked against the ledger.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Unit } from "./ledger";
import { lifeosDir } from "./roster";

const DAY_MS = 24 * 60 * 60_000;
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const localDate = (at: Date) => `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;

export const digestDir = (env: NodeJS.ProcessEnv = process.env) => env.FLEET_DIGEST_DIR ?? join(lifeosDir(env), "MEMORY", "STATE", "fleet", "digests");
export const digestPath = (dir: string, now: Date) => join(dir, `digest-${localDate(now)}.md`);

export const mergedPr = (unit: Unit) => unit.note?.prUrl ?? unit.attempts.findLast(a => a.prUrl)?.prUrl;
export const blockedAttempt = (unit: Unit) => unit.note?.attempt ?? unit.triage.attempt;
export const blockedReason = (unit: Unit) => unit.note?.reason ?? unit.triage.reason ?? "";

export function digest(units: Unit[], now: number): string {
  const since = now - DAY_MS;
  const section = (title: string, lines: string[]) => [`## ${title}`, ...(lines.length ? lines : ["- none"]), ""];
  const merged = units.filter(u => u.state === "merged" && u.changedAt > since)
    .map(u => `- ${u.key} merged${mergedPr(u) ? ` ${mergedPr(u)}` : ""}`);
  // A unit waits for the principal when its run parked on a question, and whenever the ledger holds a park on it (a
  // question asked on the issue, a refused action), whatever its state.
  const parked = units.flatMap(u => {
    const parks = (u.parked ?? []).map(p => `- ${u.key} ${p.kind === "question" ? `asks (${p.ref})` : `refused (${p.ref.slice(0, 12)})`}: ${oneLine(p.reason)}`);
    const runAsked = u.state === "parked" && !u.parked?.some(p => p.kind === "question" && oneLine(p.reason) === oneLine(u.note?.question ?? ""));
    return runAsked ? [`- ${u.key} asks: ${oneLine(u.note?.question ?? "")}`, ...parks] : parks;
  });
  const blocked = units.filter(u => u.state === "blocked").map(u => {
    const attempt = blockedAttempt(u);
    return `- ${u.key} ${oneLine(blockedReason(u))}${attempt ? ` (tried \`${oneLine(attempt.command)}\`)` : ""}`;
  });
  const escalated = units.filter(u => u.state === "escalated").map(u => `- ${u.key} ${oneLine(u.note?.reason ?? "")}`);
  return [
    `# Fleet digest ${localDate(new Date(now))}`, "",
    ...section(`Merged since ${new Date(since).toISOString()}`, merged),
    ...section("Parked", parked),
    ...section("Blocked", blocked),
    ...section("Escalated", escalated),
  ].join("\n");
}

/** Due once a day: from the configured local time until that day's digest exists. */
export function digestDue(digestAt: string, dir: string, now: Date): boolean {
  const [hours, minutes] = digestAt.split(":").map(Number) as [number, number];
  return now.getHours() * 60 + now.getMinutes() >= hours * 60 + minutes && !existsSync(digestPath(dir, now));
}

export function writeDigest(units: Unit[], dir: string, now: Date): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = digestPath(dir, now);
  writeFileSync(path, digest(units, now.getTime()), { mode: 0o600 });
  return path;
}
