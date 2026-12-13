/**
 * telos-links adapter — answers whether the links between TELOS items are well formed, through the one links reader
 * (LIFEOS/TOOLS/TelosLinks.ts; format LIFEOS/DOCUMENTATION/Telos/TelosLinks.md). Read-only; never writes TELOS.
 *
 * refs:
 *   link-errors — TelosLinks check: a dangling id, a word outside the table, a word between the wrong kinds, a
 *                 duplicate id, an annotation that cannot be read or sits under no item (value = count).
 *
 * Overrides (tests): LIFEOS_TELOS_PATH.
 */

import { existsSync } from "node:fs";
import type { Adapter } from "./types";
import type { AnswerInput } from "../Store";
import type { Question } from "../Registry";
import { telosPath } from "../../TOOLS/TelosRisks";
import { check, readGraph } from "../../TOOLS/TelosLinks";

const VERSION = "telos-links/1.0.0";

export const telosLinks: Adapter = {
  name: "telos-links",
  version: VERSION,

  async answers(questions: Question[]): Promise<AnswerInput[]> {
    const path = telosPath();
    return questions.map((q) => {
      const ref = q.answerer?.ref ?? "link-errors";
      const unknown = (evidence: string): AnswerInput => ({
        question_id: q.id, verdict: "unknown", evidence, computed_from: { touched: [], untouched: ["telos:links"] }, closer_version: VERSION,
      });
      if (ref !== "link-errors") return unknown(`unrecognized ref '${ref}'`);
      if (!existsSync(path)) return unknown(`no TELOS file at ${path}`);
      let errors: string[];
      try { errors = check(readGraph(path)).errors; } catch (e) { return unknown(`TelosLinks could not read TELOS: ${(e as Error).message}`); }
      return {
        question_id: q.id, verdict: errors.length === 0 ? "pass" : "fail", value: errors.length,
        evidence: errors.length ? errors.slice(0, 6).join("; ") + (errors.length > 6 ? `; +${errors.length - 6} more` : "") : "every id and link in TELOS reads clean",
        computed_from: { touched: [`telos-links:${path}`], untouched: ["whether each link is true to the principal's intent (that is his call, made when the link is written)"] },
        closer_version: VERSION,
      };
    });
  },
};
