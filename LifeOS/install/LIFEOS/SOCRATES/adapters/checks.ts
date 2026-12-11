/**
 * checks adapter — answers questions from the records RecordCheck writes after a
 * scheduled workflow runs an existing check (LIFEOS/MEMORY/STATE/checks/<ref>.json).
 * It reads those files only; the check itself runs in its workflow.
 *
 * Verdict per question (ref = the check name):
 *   pass     record fresh and the check exited 0
 *   fail     record fresh and the check exited with one of the question's fail codes
 *            (default: 1 and 3, the "finding" and "degraded" codes the checks use)
 *   unknown  no record, record older than 36 hours, or any other exit (unreachable, bad config)
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Adapter } from "./types";
import type { AnswerInput } from "../Store";
import type { Question } from "../Registry";
import { CHECKS_DIR, NAME_RE, type CheckRecord } from "../../TOOLS/RecordCheck";

const VERSION = "checks/1.0.0";
const STALE_MS = 36 * 3600_000;
const FAIL_EXITS = new Set([1, 3]);

export function judge(q: Question, rec: CheckRecord | null, now = Date.now()): AnswerInput {
  const ref = q.answerer?.ref ?? "";
  const base = { question_id: q.id, computed_from: { touched: [`checks:${ref}.json`], untouched: [] as string[] }, closer_version: VERSION };
  if (!rec) return { ...base, verdict: "unknown", evidence: `no record for check ${ref}; its workflow has not run` };
  const age = now - Date.parse(rec.ts);
  if (!(age >= 0) || age > STALE_MS) return { ...base, verdict: "unknown", evidence: `record for ${ref} is stale (${rec.ts})` };
  const head = rec.lines.slice(0, 3).join(" · ").slice(0, 300);
  if (rec.exit === 0) return { ...base, verdict: "pass", value: 0, evidence: `${rec.ts}: ${head}` };
  if (rec.exit !== null && FAIL_EXITS.has(rec.exit)) return { ...base, verdict: "fail", value: rec.exit, evidence: `${rec.ts}: ${head}` };
  return { ...base, verdict: "unknown", value: rec.exit, evidence: `${rec.ts}: check could not answer (exit ${rec.exit}): ${head}` };
}

export const checks: Adapter = {
  name: "checks",
  version: VERSION,
  async answers(questions: Question[]): Promise<AnswerInput[]> {
    return questions.map((q) => {
      // A ref is a check name, never a path: anything else answers unknown and reads nothing (RC 9.3.403.0 review).
      const ref = q.answerer?.ref ?? "";
      const path = join(CHECKS_DIR, `${ref}.json`);
      let rec: CheckRecord | null = null;
      if (NAME_RE.test(ref) && existsSync(path)) rec = JSON.parse(readFileSync(path, "utf8")) as CheckRecord;
      return judge(q, rec);
    });
  },
};
