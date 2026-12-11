/**
 * What an ISA has not finished yet, read one way by every gate (Airlock ISC-65, predeploy-review ISC-73).
 * A criterion is open while its box is unticked: its Test Strategy rows describe work not built yet, so a red or
 * placeholder row under it is expected and is never a control. ClaimGate in Vector applies the same rule.
 */

import { claimText, isaBody, parseIsaClaimsText, trimCellMarks } from "./IsaClaims";
import { isaSections } from "./IsaSections";
import { fencedLines } from "./IntentSections";

function criterionLines(isaText: string) {
  const fragment = !isaSections(isaText).length;
  const text = fragment ? "## Criteria\n" + isaText : isaText;
  const lines = isaBody(text).split(/\r?\n/);
  return parseIsaClaimsText(text, { includeParents: true }).claims
    .filter((claim) => {
      if (claim.dropped || claim.source !== "checkbox") return false;
      // Older callers may supply only the checkbox lines. Keep their explicit ID-and-colon syntax.
      return !fragment || /^\s*- \[[ xX]\] (?:Anti-claim |Anti:\s*)?(?:[A-Za-z][\w.-]*-[\w.-]+|[A-Za-z]+\d[\d.]*)\s*:/.test(lines[claim.line - 1]!);
    })
    .map((claim) => ({ claim, line: lines[claim.line - 1]! }));
}

/** Ids of unchecked ISA criteria, including anti-criteria. */
export function openCriteria(isaText: string): Set<string> {
  return new Set(criterionLines(isaText).filter(({ claim }) => !claim.checked).map(({ claim }) => claim.id));
}

/** Every criterion line and Test Strategy row line, keyed by the id it names, for comparing two versions of an ISA. */
export function linesById(isaText: string): Map<string, string> {
  const out = new Map<string, string[]>();
  const add = (id: string, line: string) => out.set(id, [...(out.get(id) ?? []), line.trim()]);
  for (const { claim, line } of criterionLines(isaText)) add(claim.id, line);
  for (const section of isaSections(isaText)) {
    if (section.level !== 2 || !/^Test Strategy\b/i.test(section.title)) continue;
    for (const { text, fenced } of fencedLines(isaText.slice(section.bodyStart, section.end))) {
      const cell = fenced ? undefined : /^\s*\|([^|]+)\|/.exec(text)?.[1];
      if (!cell) continue;
      const id = trimCellMarks(cell);
      if (claimText(id)?.id === id) add(id, text);
    }
  }
  return new Map([...out].map(([k, v]) => [k, v.join("\n")]));
}

/** Open criteria whose criterion line or any row changed between two versions of an ISA. */
export function openChanged(before: string, after: string): string[] {
  const open = openCriteria(after), a = linesById(before), b = linesById(after);
  return [...open].filter((id) => a.get(id) !== b.get(id)).sort();
}

/** The `## Ideal State` section (the ladder) as it reads, or "" when the ISA has none. */
export function ladderOf(isaText: string): string {
  const m = isaText.match(/^## Ideal State\n[\s\S]*?(?=^## (?!#))/m);
  return m ? m[0].trim() : "";
}
