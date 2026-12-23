export const DEFAULT_ADVISOR_TIMEOUT_MS = 40_000;
export type AdvisorInput = { question: string; repo: string; issueUrl: string; timeoutMs?: number };
export type Framed = { prompt: string; options: string[] };

export function advisorTimeoutMs(value: unknown, label: string): number {
  // Larger delays overflow the signed timer range and can fire immediately.
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > 2_147_483_647)
    throw new RangeError(`${label} must be a positive whole number of milliseconds (at most 2147483647)`);
  return value;
}

export function parseInput(raw: string): AdvisorInput {
  let j: unknown;
  try { j = JSON.parse(raw); } catch { throw new Error("stdin is not JSON"); }
  const { question, repo, issueUrl, timeoutMs } = (j ?? {}) as Record<string, unknown>;
  if (typeof question !== "string" || !question.trim()) throw new Error("question must be a non-empty string");
  if (typeof repo !== "string" || typeof issueUrl !== "string") throw new Error("repo and issueUrl must be strings");
  return { question, repo, issueUrl, ...(timeoutMs !== undefined && { timeoutMs: advisorTimeoutMs(timeoutMs, "timeoutMs") }) };
}

const LABELED = /^\s*(?:option\s+([a-z]|\d{1,2})\s*[:.)\-–—]|\(?([a-z]|\d{1,2})[.)])\s+(\S.*)$/i;
const BULLET = /^\s*[-*•]\s+(\S.*)$/;
const INLINE = /(?:\boption\s+([a-z]|\d{1,2})\s*[:.)]|\(([a-z]|\d{1,2})\))\s+/gi;

function inSequence(labels: string[]): boolean {
  if (labels.every(l => /^\d+$/.test(l))) return labels.every((l, i) => Number(l) === i + 1);
  return labels.every((l, i) => /^[a-z]$/i.test(l) && l.toLowerCase().charCodeAt(0) === "a".charCodeAt(0) + i);
}

export const cleanOption = (text: string) => text.trim().replace(/(?:[,;]?\s*\b(?:or|and)\s*)?[,;?]?\s*$/i, "").trim();

export function listedOptions(question: string, cleanLine = (text: string) => text.trim()): Framed | null {
  const lines = question.split(/\r?\n/);
  const labeled = lines.map(l => LABELED.exec(l)).map((m, i) => ({ m, i })).filter(x => x.m);
  if (labeled.length >= 2 && inSequence(labeled.map(x => (x.m![1] ?? x.m![2])!))) {
    const rows = new Set(labeled.map(x => x.i));
    return { prompt: lines.filter((_, i) => !rows.has(i)).join(" "), options: labeled.map(x => cleanLine(x.m![3]!)) };
  }
  const first = lines.findIndex(l => BULLET.test(l));
  if (first >= 0) {
    const tail = lines.slice(first).filter(l => l.trim());
    if (tail.length >= 2 && tail.every(l => BULLET.test(l)))
      return { prompt: lines.slice(0, first).join(" "), options: tail.map(l => cleanLine(BULLET.exec(l)![1]!)) };
  }
  const text = lines.join(" ");
  const marks = [...text.matchAll(INLINE)];
  if (marks.length >= 2 && inSequence(marks.map(m => (m[1] ?? m[2])!))) {
    const parts = marks.map((m, i) => text.slice(m.index! + m[0].length, marks[i + 1]?.index ?? text.length));
    return { prompt: text.slice(0, marks[0]!.index), options: parts.map(cleanOption) };
  }
  return null;
}
