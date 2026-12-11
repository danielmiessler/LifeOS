/**
 * Conditions — the standing-condition ideal kind (Loop ISA ISC-15, LoopSystem.md § Two kinds of ideal).
 *
 * A condition is a TELOS Ideal State bullet ending in `— type: condition`, with three fields after the id:
 *
 *   - **On stage:** Sharp and fed whenever I'm presenting — type: condition — id: IS-0901 — when: calendar:talk — lead: 90m — threat: meal.since > 4h
 *
 *   when:    the situation, as a signal the current-state lane can see (`calendar:<event kind>`)
 *   lead:    how early the Loop must notice for a move to still help (`90m`, `2h`)
 *   threat:  the reading that breaks the condition (`<signal>.since > <duration>`)
 *
 * A row missing any of the three is not a condition the Loop can watch and is skipped.
 * Pure: the caller passes file content in; nothing here reads or writes a file.
 *
 * @version 0.0.1.0
 */
import { ID_RE } from "../IDEALSTATE/Rows";

export type Condition = {
  id: string;
  file: string;
  line: number;
  label: string;
  text: string;
  when: { source: "calendar"; kind: string };
  leadMin: number;
  threat: { signal: string; sinceMin: number };
};

const ROW_RE = /^\s*-\s+(.+?)\s+—\s+type:\s+condition\b(.*)$/;
const LABEL_RE = /^\*\*(.+?):\*\*\s*(.*)$/;

/** `90m`, `2h`, `1h30m` → minutes; undefined when it does not parse. */
export function minutes(s: string): number | undefined {
  const m = s.trim().match(/^(?:(\d+)h)?(?:(\d+)m)?$/);
  if (!m || (!m[1] && !m[2])) return undefined;
  return Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0);
}

function field(tail: string, name: string): string | undefined {
  const m = tail.match(new RegExp(`—\\s+${name}:\\s+([^—]+?)\\s*(?=—|$)`));
  return m?.[1];
}

export function parseConditions(file: string, content: string): Condition[] {
  const out: Condition[] = [];
  content.split("\n").forEach((raw, i) => {
    const m = raw.match(ROW_RE);
    if (!m) return;
    const tail = m[2] ?? "";
    const id = field(tail, "id");
    const when = field(tail, "when")?.match(/^calendar:([\w-]+)$/);
    const leadMin = minutes(field(tail, "lead") ?? "");
    const threat = field(tail, "threat")?.match(/^([\w-]+)\.since\s*>\s*(\S+)$/);
    const sinceMin = threat ? minutes(threat[2]) : undefined;
    if (!id || !ID_RE.test(id) || !when || leadMin === undefined || !threat || sinceMin === undefined) return;
    const lm = m[1].match(LABEL_RE);
    out.push({
      id,
      file,
      line: i + 1,
      label: lm ? lm[1] : m[1],
      text: lm ? lm[2] : m[1],
      when: { source: "calendar", kind: when[1] },
      leadMin,
      threat: { signal: threat[1], sinceMin },
    });
  });
  return out;
}
