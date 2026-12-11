import { join } from "node:path";
import { P, RESET, separator } from "../Ansi";
import type { State } from "../State";
import { readText } from "../Cache";

const len = (s: string): number => Array.from(s).length;

/** `fold -s -w N`: break after the last blank that fits, hard-break a word longer than the width. */
export function foldWords(text: string, width: number): string[] {
  const out: string[] = [];
  let line = "", lastBlank = -1;
  for (const ch of Array.from(text)) {
    if (Array.from(line).length >= width) {
      if (lastBlank >= 0) {
        const chars = Array.from(line);
        out.push(chars.slice(0, lastBlank + 1).join(""));
        line = chars.slice(lastBlank + 1).join("");
      } else { out.push(line); line = ""; }
      lastBlank = -1;
      const rest = Array.from(line);
      for (let i = rest.length - 1; i >= 0; i--) if (rest[i] === " ") { lastBlank = i; break; }
    }
    line += ch;
    if (ch === " ") lastBlank = Array.from(line).length - 1;
  }
  if (line) out.push(line);
  return out;
}

/**
 * The quote between two light rules, then a blank line. Claude Code drops empty statusline lines, so the blank line
 * carries a reset code to keep it. A phone gets no blank line: a row there is worth more than the spacing.
 */
export function renderQuote(state: State): string {
  const quote = quoteLines(state);
  if (!quote) return "";
  const rule = separator(state.geometry.content, state.geometry.density, "┄");
  return state.geometry.phone ? `${rule}${quote}${rule}` : `${rule}${quote}${rule}${RESET}\n`;
}

/** The deterministic minute quote: (epoch / 60) % count picks the row, no cache, no network. Every quote takes the same
 *  number of rows at a given width, the rows nine in ten quotes fit in, so the statusline keeps one height as the
 *  quote changes each minute. */
function quoteLines(state: State): string {
  const raw = readText(join(state.root, "USER", "PRINCIPAL", "Quotes.txt"));
  if (raw === null) return "";
  const rowsAll = raw.split("\n");
  const count = rowsAll.length - 1;
  if (count <= 0) return "";
  const width = state.geometry.content;
  const rows = rowsAt(raw, rowsAll.slice(0, count), width);
  // The minute's quote, or the next one that fits the reserved rows: a rare very long quote is skipped, never squeezed.
  let lines: string[] = [];
  for (let k = 0; k < count; k++) {
    lines = entryLines(rowsAll[(Math.trunc(state.now / 60) + k) % count]!, width);
    if (lines.length > 0 && lines.length <= rows) break;
  }
  if (lines.length === 0 || lines.length > rows) return "";
  while (lines.length < rows) lines.push(RESET); // Claude Code drops an empty line; a reset code keeps it
  return lines.map((l) => `${l}\n`).join("");
}

let rowsMemo: { key: string; rows: number } | null = null;
/** The rows nine in ten quotes fit in at this width, remembered until the file or the width changes. */
function rowsAt(raw: string, entries: string[], width: number): number {
  const key = `${width}:${raw.length}:${raw.slice(0, 64)}`;
  if (rowsMemo?.key === key) return rowsMemo.rows;
  const heights = entries.map((e) => entryLines(e, width).length).filter((h) => h > 0).sort((a, b) => a - b);
  const rows = heights.length ? heights[Math.min(heights.length - 1, Math.floor(heights.length * 0.9))]! : 1;
  rowsMemo = { key, rows };
  return rows;
}

/** One "text|author" entry laid out at `width`: the coloured lines, unterminated; [] for a malformed entry. */
export function entryLines(entry: string, width: number): string[] {
  const bar = entry.indexOf("|");
  if (bar < 0) return [];
  const text = entry.slice(0, bar), author = entry.slice(bar + 1);
  if (!text || !author) return [];
  const open = P.slate400, auth = P.quoteAuthor;
  if (len(text) + len(author) + 6 <= width) return [`${open}"${text}"${RESET} ${auth}—${author}${RESET}`];
  // Continuation lines open with two spaces and the last one closes with a quote mark, so a folded line leaves 3 cells.
  const fold = Math.max(12, width - 3);
  const lines = foldWords(text, fold).map(l => l.replace(/ $/, "")).filter(l => l !== "");
  if (lines.length === 0) return [];
  const out: string[] = [];
  for (let i = 0; i < lines.length - 1; i++) out.push(i === 0 ? `${open}"${lines[i]}${RESET}` : `  ${open}${lines[i]}${RESET}`);
  const last = lines[lines.length - 1]!;
  const first = lines.length === 1;
  const prefix = first ? `${open}"` : `  ${open}`;
  const shared = (first ? 0 : 2) + (first ? 1 : 0) + len(last) + 1 + 1 + 3 + len(author);
  if (shared <= width) return [...out, `${prefix}${last}"${RESET} ${auth}—${author}${RESET}`];
  // On its own line the author is indented when there is room, else flush, else only the surname.
  const byline = 3 + len(author) <= width ? `  —${author}` : 1 + len(author) <= width ? `—${author}` : `—${author.split(" ").pop()}`;
  return [...out, `${prefix}${last}"${RESET}`, `${auth}${byline}${RESET}`];
}
