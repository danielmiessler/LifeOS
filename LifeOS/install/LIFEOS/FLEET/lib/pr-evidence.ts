/**
 * The quality evidence a PR is opened on. `fleet quality --checkout` records one
 * result per exact repo, base branch and head commit, with the base's tip as it judged it (`base_sha`) and the files the
 * change touches; `act` opens a PR only when the record for what it is about to publish exists, GitHub's base tip is
 * still `base_sha`, and the record holds no problem, and builds the PR body from it. This module reads and judges the
 * record; it never runs a gate itself, so act.ts can load it without the quality runner.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { writeFileNoFollow } from "../../TOOLS/lib/NoFollowWrite";
import type { Ledger, Unit } from "./ledger";
import type { Finding, QualityResult, DiffReview } from "./quality";
import { lifeosDir } from "./roster";
import { squash } from "./ruling";

/** MEMORY/STATE/fleet/quality/: one file per repo, base and head that passed through `fleet quality --checkout`. */
export const qualityDir = (env: NodeJS.ProcessEnv = process.env): string => env.FLEET_QUALITY_DIR ?? join(lifeosDir(env), "MEMORY", "STATE", "fleet", "quality");

export type PrEvidence = { repo: string; base: string; base_sha: string; head: string; files: string[]; quality: QualityResult };

const fileFor = (repo: string, base: string, head: string, dir: string) =>
  join(dir, `${createHash("sha256").update(JSON.stringify([repo.toLowerCase(), base, head.toLowerCase()])).digest("hex")}.json`);

const answered = (f: Finding) => (f.status === "fixed" || f.status === "rebutted") && typeof f.note === "string" && !!f.note.trim();
const blockingSeverity = (f: Finding) => f.severity === "high";
export const blocksReview = (f: Finding) => blockingSeverity(f) && !answered(f);
const needsAdvisoryAnswer = (f: Finding) => !blockingSeverity(f) && !answered(f);

const ADVISORY = "advisory, not fixed: ";
/** Apply after the worker's responses, before saving the review and rendering its table. Only an answer given to this very
 *  finding counts: a note from the ledger would put the owner's words on a finding the owner never saw. */
export function answerAdvisory(f: Finding): Finding {
  if (!needsAdvisoryAnswer(f)) return f;
  return { ...f, status: "rebutted", note: ADVISORY + squash(f.note?.trim() || "below the blocking severity") };
}

/** The medium findings nobody answered. They do not block, but the next review often raises one again as high. */
export function mediumLeft(findings: Finding[]): Finding[] | undefined {
  const left = findings.filter(f => f.severity === "medium" && (!answered(f) || f.note!.startsWith(ADVISORY)));
  return left.length ? left : undefined;
}

export const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\r\n?|\n/g, " ");

export function findingRow(f: Finding, status = f.note?.startsWith(ADVISORY) ? "not fixed" : f.status): string {
  const where = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : "";
  return `| ${f.id} | ${f.severity} | ${cell(where)} | ${cell(f.summary)} | ${status} | ${cell(f.note ?? "")} |`;
}

export function reviewProblems(r: DiffReview): string[] {
  if (r.status === "off") return [];
  if (r.status !== "reviewed") return [`review ${r.status}${r.reason ? `: ${r.reason}` : ""}`];
  const open = r.findings.filter(blocksReview);
  return [
    ...(open.length ? [`${open.length} review finding${open.length === 1 ? "" : "s"} not answered (${open.map((f) => f.id).join(", ")})`] : []),
    ...(r.verdict === "fail" && !r.findings.length ? ["the reviewer failed the change but named no finding to answer"] : []),
  ];
}

/** What a test-only change must give the sabotage proof: a table row's printed name cannot be tied to its declaration. */
export const SABOTAGE_NAME = "Give at least one added or changed test its own plain string name on the declaration line, and make that test fail with the sabotage and pass without it. Never rely on test.each, it.each or a computed name for this proof.";

/** Every reason this quality result cannot open a PR: unanswered review, weakened or focused test, unproved test, unexplained timeout raise, marker test not passing. A marker test left for the Mac is reported in the PR body and blocks nothing. Pure. */
export function qualityProblems(q: Pick<QualityResult, "retry" | "review" | "fail_before" | "timeouts" | "markers"> & Partial<Pick<QualityResult, "simplify" | "prerequisite">>): string[] {
  if (q.prerequisite) return [q.prerequisite];
  if (q.retry) return [q.retry];
  // Older results can contain a redundant file-level row beside the named cases.
  const named = new Set(q.fail_before.filter(p => p.test !== undefined).map(p => p.file));
  const applicable = q.fail_before.filter(p => !p.notApplicable && !(p.unproved && named.has(p.file)));
  const proved = applicable.some(p => p.proved && p.failedBefore && p.passedAfter);
  const unproved = applicable.filter(p => !p.passedAfter || !proved);
  const raises = q.timeouts.raises.filter((t) => !t.allowed);
  const markers = q.markers.tests.filter((t) => t.status !== "pass" && t.status !== "left-for-mac");
  return [
    ...reviewProblems(q.review),
    ...(q.simplify ?? []).filter((s) => s.kind === "weakened-test" || s.kind === "focused-test")
      .map((s) => `${s.file}:${s.line} lets the tests pass without running them: ${s.text}`),
    ...(q.markers.partial ? ["partial marker coverage: rerun quality to check every matching test"] : []),
    ...unproved.map((p) => `${p.file}${p.test ? ` > ${p.test}` : ""} has no fail-before proof${p.note ? `: ${p.note.split("\n")[0]}` : ""}`),
    ...raises.map((t) => `${t.file}:${t.line} raises a test timeout without a spawn, a why line and a timing table`),
    ...markers.map((t) => `marker test ${t.file} ${t.status === "not-run" ? `was not run${t.note ? `: ${t.note}` : ""}` : `failed${t.exit !== undefined ? ` (exit ${t.exit})` : ""}`}`),
  ];
}

export function draftedDoneCheck(unit: Pick<Unit, "triage">): string | undefined {
  const evidence = unit.triage.evidence;
  if (evidence && "doneCheckSource" in evidence && evidence.doneCheckSource === "drafted")
    return `Done check (drafted by Fleet): ${evidence.doneCheck}`;
}

// The quality runner records by commit, without a unit key. Scope the run identity to this invocation
// so concurrent gates cannot attach another unit's check to the PR.
const qualityRun = new AsyncLocalStorage<{ ledger: Ledger; runId: string }>();
export function withRunEvidence<T>(ledger: Ledger, runDir: string, gates: () => Promise<T>): Promise<T> {
  return qualityRun.run({ ledger, runId: basename(runDir) }, gates);
}

export function recordEvidence(e: PrEvidence, dir = qualityDir()): string {
  const run = qualityRun.getStore();
  const unit = run?.ledger.peek().find(u => u.key.toLowerCase().startsWith(`${e.repo.toLowerCase()}#`) && u.attempts.at(-1)?.runId === run.runId);
  const drafted = unit?.members
    ? unit.members.flatMap(m => {
      const check = draftedDoneCheck(m);
      return check ? [`${m.key} — ${check}`] : [];
    }).join("\n\n")
    : unit && draftedDoneCheck(unit);
  if (drafted) e = { ...e, quality: { ...e.quality, pr_body: `${drafted}\n\n${e.quality.pr_body}` } };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = fileFor(e.repo, e.base, e.head, dir);
  writeFileNoFollow(file, JSON.stringify(e) + "\n", { durable: true, mode: 0o600 });
  return file;
}

/** The recorded evidence for exactly this repo, base and head, or null. A record naming anything else, or no base SHA, is not this PR's. */
export function evidenceFor(repo: string, base: string, head: string, dir = qualityDir()): PrEvidence | null {
  let e: PrEvidence;
  try { e = JSON.parse(readFileSync(fileFor(repo, base, head, dir), "utf8")); } catch { return null; }
  const same = e && typeof e.repo === "string" && e.repo.toLowerCase() === repo.toLowerCase() && e.base === base &&
    typeof e.head === "string" && e.head.toLowerCase() === head.toLowerCase() && typeof e.quality?.pr_body === "string" &&
    typeof e.base_sha === "string" && /^[a-f0-9]{40}$/.test(e.base_sha) && Array.isArray(e.files) && e.files.every((f) => typeof f === "string");
  if (!same || !Array.isArray(e.quality.review?.findings)) return null;
  // Refresh stale passing records through quality so the report and PR agree. Keep blockers for reviewProblems to explain.
  // Records saved before advisory rows read "not fixed" carry the stored status.
  const rows = new Set(e.quality.pr_body.split("\n"));
  return e.quality.review.findings.every(f => blocksReview(f) ||
    (answered(f) && !/[\r\n]/.test(f.note!) && (rows.has(findingRow(f)) || rows.has(findingRow(f, f.status))))) ? e : null;
}
