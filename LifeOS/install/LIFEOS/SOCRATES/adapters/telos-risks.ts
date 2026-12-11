/**
 * telos-risks adapter — answers register-health questions about the principal's life risks through
 * Cassandra, the risk register (LIFEOS/CASSANDRA/Cassandra.ts; Socrates ISA ISC-31, Cassandra ISA ISC-20).
 * The coverage and link logic lives in Cassandra only, so this adapter and Pulse `/risk` can never disagree.
 * Read-only; never rescores, never edits TELOS.
 *
 * refs:
 *   overdue-review  — risks whose review_by is missing or ≤ today (value = count)
 *   unwatched       — risks whose detect leg Cassandra does not count as covered AND that nothing watches:
 *                     no active Socrates question they link, no finder Achilles knows on an open estate
 *                     child (value = count). Unanswerable questions and free text never count as watching.
 *   broken-links    — Cassandra's validate: parse errors, unresolved link tokens, estate rows naming no
 *                     life risk, open High or Critical estate rows with no parent, failed sources (value = count).
 *
 * Overrides (tests): LIFEOS_TELOS_PATH plus the Cassandra source overrides (THREATMODEL_DATA_DIR,
 * SOCRATES_QUESTIONS_DIR, ACHILLES_REGISTRY_PATH, LIFEOS_INCIDENTS_DIR, LIFEOS_INCIDENT_STORE,
 * LIFEOS_PLAYBOOK_RUNS, LIFEOS_ATLAS_SNAPSHOT, SECURITY_POSTURE_PATH, PRINCIPAL_TELOS_PATH).
 */

import type { Adapter } from "./types";
import type { AnswerInput } from "../Store";
import type { Question } from "../Registry";
import { telosPath } from "../../TOOLS/TelosRisks";
import { coverage, isCovered, loadSources, review, validate, watchers } from "../../CASSANDRA/Cassandra";

const VERSION = "telos-risks/2.0.0";

export const telosRisks: Adapter = {
  name: "telos-risks",
  version: VERSION,

  async answers(questions: Question[]): Promise<AnswerInput[]> {
    const src = loadSources();
    const touched = `cassandra:${telosPath()}#Risks (${src.life.risks.length} rows)`;
    const unknown = (q: Question, evidence: string, untouched: string[]): AnswerInput => ({
      question_id: q.id, verdict: "unknown", evidence, computed_from: { touched: [], untouched }, closer_version: VERSION,
    });
    if (src.life.sectionLine === null) return questions.map((q) => unknown(q, `TELOS has no \`## Risks\` section (${telosPath()})`, ["telos:Risks"]));

    return questions.map((q) => {
      const ref = q.answerer?.ref ?? "overdue-review";
      if (ref === "overdue-review") {
        const due = new Set(review(src, null).overdue);
        const rows = src.life.risks.filter((r) => due.has(r.id));
        return {
          question_id: q.id, verdict: rows.length === 0 ? "pass" : "fail", value: rows.length,
          evidence: rows.length ? rows.map((r) => `${r.id}${r.review_by ? `(${r.review_by})` : "(no date)"}`).join(", ") : "every risk carries a future review date",
          computed_from: { touched: [touched], untouched: ["whether the review actually rescored anything (this checks the discipline, not the judgment)"] },
          closer_version: VERSION,
        };
      }
      if (ref === "unwatched") {
        if (src.socrates.state === "error") return unknown(q, `Socrates question packs unreadable: ${src.socrates.error}`, ["socrates:questions"]);
        const c = coverage(src);
        const bad = src.life.risks.filter((r) => !isCovered(c[r.id].detect.shown) && c[r.id].detect.shown !== "outside" && watchers(r, src).length === 0);
        return {
          question_id: q.id, verdict: bad.length === 0 ? "pass" : "fail", value: bad.length,
          evidence: bad.length ? bad.map((r) => `${r.id}(detect ${c[r.id].detect.shown}, nothing watching)`).join(", ") : "every risk is covered on detect or watched by an active question or finder",
          computed_from: { touched: [touched, "socrates:questions/*.json (status)", "threatmodel:risk-register.json (detect_refs)"], untouched: ["whether the watcher actually observes the scenario (semantic fit is the human review)"] },
          closer_version: VERSION,
        };
      }
      if (ref === "broken-links") {
        const errors = validate(src);
        return {
          question_id: q.id, verdict: errors.length === 0 ? "pass" : "fail", value: errors.length,
          evidence: errors.length ? errors.slice(0, 6).join("; ") + (errors.length > 6 ? `; +${errors.length - 6} more` : "") : "the register parses clean and every link resolves",
          computed_from: {
            touched: [touched, "threatmodel:risk-register.json", "socrates:questions/*.json", "achilles:registry.json", "incidents/", "security-posture § 9", "principal-telos ids"],
            untouched: ["whether a resolved link still describes the same risk (semantic drift is the human review)"],
          },
          closer_version: VERSION,
        };
      }
      return unknown(q, `unrecognized ref '${ref}'`, ["telos:Risks"]);
    });
  },
};
