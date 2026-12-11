import { BAND, P, RESET, T, band } from "../Ansi";
import type { State } from "../State";

const LABEL = P.slate400, VALUE = T.text, UNIT = P.slate500;
const len = (s: string): number => Array.from(s).length;

/**
 * `IFS=$'\t' read -r a b c ...`: tabs are IFS whitespace, so runs collapse and edge tabs vanish; the last
 * name takes the rest of the line. Names not reached are empty.
 */
export function readFields(line: string, count: number): string[] {
  const out: string[] = [];
  let rest = line.replace(/^\t+/, "");
  while (out.length < count - 1 && rest !== "") {
    const i = rest.indexOf("\t");
    if (i < 0) { out.push(rest); rest = ""; break; }
    out.push(rest.slice(0, i));
    rest = rest.slice(i).replace(/^\t+/, "");
  }
  if (out.length < count) out.push(rest.replace(/\t+$/, ""));
  while (out.length < count) out.push("");
  return out;
}

/** How fast we are moving: segments flow into rows no wider than the frame, breaking only between segments. */
export function renderCosmos(state: State): string {
  const raw = state.cache.text("cosmos-line.txt");
  if (!raw) return "";
  const width = state.geometry.content;
  // A narrow pane (a phone) packs tighter: two spaces between segments and no heading after a speed ("KM/S → CYGNUS" is
  // "KM/S"), so pairs share a row instead of each taking its own.
  const narrow = width < 56, gap = narrow ? 2 : 3;
  // The refresh caches without a trailing newline, so the final line is a full segment; blank lines are skipped below.
  const lines = raw.split("\n");
  let out = "", row = "", used = 0;
  for (const line of lines) {
    const [icon, label, num, whole] = readFields(line, 4);
    const unit = narrow ? whole.split(" → ")[0]! : whole;
    if (!label || !num) continue;
    let segWidth = 2 + 1 + len(label) + 1 + len(num);
    let seg = `${icon} ${LABEL}${label}${RESET} ${VALUE}${num}${RESET}`;
    // A unit that would push the segment past the frame is dropped; the number keeps its label.
    if (unit && segWidth + 1 + len(unit) <= width) { segWidth += 1 + len(unit); seg += ` ${UNIT}${unit}${RESET}`; }
    if (used > 0 && used + gap + segWidth > width) { out += `${row}\n`; row = ""; used = 0; }
    if (used > 0) { row += `${" ".repeat(gap)}${seg}`; used += gap + segWidth; }
    else { row = seg; used = segWidth; }
  }
  const lit = used > 0 ? `${out}${row}\n` : out;
  return lit.split("\n").map((line) => line ? band(line, width, BAND.cosmos) : line).join("\n");
}
