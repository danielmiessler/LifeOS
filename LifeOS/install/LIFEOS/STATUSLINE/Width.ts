export type Density = 1 | 2 | 3;
export type Tier = "xs" | "sm" | "md" | "lg" | "xl" | "xxl";
export interface Geometry {
  columns: number;
  lines: number;
  width: number;
  content: number;
  density: Density;
  tier: Tier;
  phone: boolean;
  /** Rows the status line may use: the pane's lines less a reserve for the conversation and prompt; Infinity when LINES is unset. */
  budget: number;
  /** Left padding that centers the content block in the pane; 0 when left-aligned. */
  margin: number;
  /** Lines are centered at every size (block in the pane, each line in the block); LIFEOS_STATUSLINE_ALIGN=left turns it off. */
  centered: boolean;
  stamp: string;
}

/** Cells Claude Code keeps for itself across a status line: 2 of padding on each side. */
export const CHROME = 4;

export function positiveInt(value: string | undefined): number {
  return value && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : 0;
}

/**
 * The width comes from COLUMNS, which Claude Code sets to the pane it draws into, then the width the last COLUMNS render
 * persisted, then 80. The bash's tiers 1-3 (kitten @ ls, stty size </dev/tty, tput cols) are gone: each cost a process
 * every render, the statusline process has no controlling terminal (ps shows tty ??), so stty cannot answer, and
 * kitten reports the whole Kitty window, which is wider than a herdr or split pane.
 */
export function geometry(env: Record<string, string | undefined>, cachedWidth: string | null): Geometry {
  const columns = positiveInt(env.COLUMNS);
  const lines = positiveInt(env.LINES);
  const width = columns || positiveInt(cachedWidth?.trim()) || 80;
  const tier: Tier = width < 30 ? "xs" : width < 45 ? "sm" : width < 60 ? "md" : width < 80 ? "lg" : width < 110 ? "xl" : "xxl";
  const density: Density = width < 45 ? 1 : width < 80 ? 2 : 3;
  const cap = /^\d+$/.test(env.LIFEOS_STATUSLINE_MAX_WIDTH ?? "100") ? Number(env.LIFEOS_STATUSLINE_MAX_WIDTH ?? 100) : 100;
  // Claude Code draws the status line 2 cells in from each pane edge and ends any longer line with "…" (measured at
  // COLUMNS=100: 96 cells show, the 97th is cut), so the usable width is the pane less CHROME.
  const content = Math.max(10, cap > 0 ? Math.min(width - CHROME, cap) : width - CHROME);
  // Width picks the shape and height picks how much, so a small phone display still shows as many rows as fit.
  // A pane under 80 columns gets the phone set of rows (Term on the iPhone draws sessions at 78 columns); LIFEOS_STATUSLINE_COMPACT=0 or 1 forces either.
  // A short pane of any width keeps its layout and drops rows to fit the budget (Render.ts), so it no longer falls to two lines.
  const phone = env.LIFEOS_STATUSLINE_COMPACT === "1" || (env.LIFEOS_STATUSLINE_COMPACT !== "0" && columns > 0 && columns < 80);
  const budget = rowBudget(lines, phone);
  // Every layout is centered, the phone one included.
  const centered = env.LIFEOS_STATUSLINE_ALIGN !== "left";
  const margin = centered ? Math.max(0, Math.trunc((width - CHROME - content) / 2)) : 0;
  return { columns, lines, width, content, density, tier, phone, budget, margin, centered, stamp: `${env.COLUMNS || "0"}x${env.LINES || "0"}` };
}

/**
 * The pane's lines less a reserve for the conversation and the prompt: max(8, 35%) of them, 70% on a phone, whose
 * conversation is already narrow (Moshi in herdr on the iPhone is about 45x35, which leaves the status line 10 rows). At least 3 rows; Infinity when unknown.
 */
export function rowBudget(lines: number, phone = false): number {
  return lines > 0 ? Math.max(3, lines - Math.max(8, Math.round(lines * (phone ? 0.7 : 0.35)))) : Infinity;
}

/** A line of only rule characters: what separates rows, so two touching after a dropped section say nothing. */
const RULE = /^[─┄┈\s]+$/;
const plainOf = (line: string): string => line.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

/**
 * The frame's sections cut to `budget` rows: whole sections leave, lowest priority first, until the rows fit, then runs of
 * rule lines left touching collapse to one; with `rules` false (the phone) every rule line goes, since a row there is too
 * dear to spend on a divider. Order is kept; a section with no priority never leaves.
 */
export function fitRows(parts: readonly { priority?: number; text: string; alt?: string | (() => string) }[], budget: number, rules = true): string {
  const kept = parts.map((p) => p.text);
  const order = parts.map((p, i) => ({ i, p: p.priority })).filter((x) => x.p !== undefined && kept[x.i]).sort((a, b) => a.p! - b.p! || b.i - a.i);
  const total = (): number => collapse(kept.join(""), rules).split("\n").length - 1;
  const dropped: number[] = [];
  // A row with a shorter form tries it before it leaves.
  // A function form is built only when it is needed, so a pane with room never pays for it.
  const alts = new Map<number, string>();
  const altOf = (i: number): string => { const a = parts[i]!.alt; if (typeof a !== "function") return a ?? ""; if (!alts.has(i)) alts.set(i, a()); return alts.get(i)!; };
  const shorter = (i: number): boolean => { const alt = altOf(i); if (!alt || kept[i] === alt) return false; kept[i] = alt; return total() <= budget; };
  let shrank = false;
  for (const { i } of order) { if (total() <= budget) break; if (shorter(i)) { shrank = true; break; } kept[i] = ""; dropped.push(i); }
  // A tall row that had to leave (or shrink) may free room for shorter, lower ones dropped before it: those come back, highest first.
  for (const i of (shrank ? dropped : dropped.slice(0, -1)).reverse()) { kept[i] = parts[i]!.text; if (total() > budget && !shorter(i)) kept[i] = ""; }
  return collapse(kept.join(""), rules);
}

function collapse(text: string, rules: boolean): string {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const rule = line !== "" && RULE.test(plainOf(line));
    const prev = out.length ? out[out.length - 1]! : "";
    if (rule && (!rules || (prev !== "" && RULE.test(plainOf(prev))))) continue;
    out.push(line);
  }
  // A frame never opens on a rule.
  while (out.length > 1 && out[0] !== "" && RULE.test(plainOf(out[0]!))) out.shift();
  return out.join("\n");
}

export function label(density: Density, full: string, short: string, glyph: string): string {
  return density === 3 ? full : density === 2 ? short : glyph;
}

export const cellWidth = (text: string): number => Bun.stringWidth(text);

/**
 * The first candidate that fits `width` terminal cells, else the last. Rows list their forms fullest first, so a row
 * fills a wide pane and gets more concise as the pane narrows instead of wrapping. ANSI codes are not counted.
 */
export function fit(width: number, ...candidates: string[]): string {
  for (const candidate of candidates) if (cellWidth(candidate) <= width) return candidate;
  return candidates[candidates.length - 1] ?? "";
}
/** One piece of a packed row: its forms fullest first ("" means it may vanish), and its rank (lower gives way first). */
export interface Segment { group: number; rank: number; forms: string[] }

/**
 * A row from ranked segments: segments in one group join with two spaces, groups with `sep`. While the row is wider
 * than `width`, the lowest-ranked segment with a shorter form left steps to it, so the least important detail goes
 * first and no row lists its narrower versions by hand.
 */
export function pack(width: number, segments: Segment[], sep: string): string {
  const at = segments.map(() => 0);
  const draw = (): string => {
    const groups = new Map<number, string[]>();
    segments.forEach((s, i) => { const f = s.forms[at[i]!] ?? ""; if (f) groups.set(s.group, [...(groups.get(s.group) ?? []), f]); });
    return [...groups.keys()].sort((a, b) => a - b).map((g) => groups.get(g)!.join("  ")).join(sep);
  };
  for (;;) {
    const row = draw();
    if (cellWidth(row) <= width) return row;
    const order = segments.map((_, i) => i).filter((i) => at[i]! < segments[i]!.forms.length - 1).sort((a, b) => segments[a]!.rank - segments[b]!.rank);
    if (order.length === 0) return row;
    at[order[0]!]!++;
  }
}

/** Cut `text` to `width` cells at a word boundary with an ellipsis; a single over-long word is cut mid-word. */
export function ellipsize(text: string, width: number): string {
  if (cellWidth(text) <= width) return text;
  let out = "";
  for (const word of text.split(" ")) {
    const next = out ? `${out} ${word}` : word;
    if (cellWidth(next) + 1 > width) break;
    out = next;
  }
  if (out) return `${out}…`;
  return `${Array.from(text).slice(0, Math.max(0, width - 1)).join("")}…`;
}

/**
 * Terminal cells by the simple rule the money row and the account chips use: astral-plane pictographs (emoji) take
 * two cells, variation selectors and joiners none, everything else one. ANSI codes are not counted.
 */
export function pictographCells(s: string): number {
  const plain = s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  let w = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp === 0xfe0f || cp === 0x200d) continue;
    w += cp >= 0x1f000 ? 2 : 1;
  }
  return w;
}

/** Legacy header padding uses code points, not terminal cells. */
export const codepoints = (text: string): number => Array.from(text).length;
