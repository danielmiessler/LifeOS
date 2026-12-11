import { P, RESET, separator, usageColor } from "../Ansi";
import { icon } from "../Glyphs";
import { modelBarColor, renderContextBar } from "../ContextBar";
import { contextInput } from "../producers/Startup";
import { cellWidth, codepoints, label } from "../Width";
import type { State } from "../State";
import { startupLoad } from "./Files";
import { ladderModel } from "./Ladder";

/** C's `printf '%.1f'`: round-half-even on exact ties, which JavaScript's toFixed rounds up. */
export function oneDecimal(value: number): string {
  const quarters = value * 4;
  if (Number.isInteger(quarters) && quarters % 2 !== 0) {
    const tenths = value * 10;
    const down = Math.floor(tenths);
    return ((down % 2 === 0 ? down : down + 1) / 10).toFixed(1);
  }
  return value.toFixed(1);
}

/** A token count as the row shows it: 594K, 1M, 1.5M. */
export function tokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${String(Math.round(tokens / 100_000) / 10)}M`;
  return tokens >= 1000 ? `${Math.round(tokens / 1000)}K` : String(Math.max(0, Math.round(tokens)));
}

/** CONTEXT row: the session-mix bar, tokens in context over the model's whole window, the percentage, the startup-load cell, then the closing rule. */
export function renderContext(state: State): string {
  const { pct, max, tokens, compactAt } = contextInput(state);
  const { content, density } = state.geometry;
  const raw = /^-?\d+/.exec(pct);
  const rawPct = raw ? Number(raw[0]) : 0;
  const numeric = Number(pct);
  const display = Number.isFinite(numeric) && pct.trim() !== "" ? oneDecimal(numeric) : String(rawPct);
  // The label with its symbol, measured rather than assumed, plus the space after it.
  const tag = density === 1 ? icon("context").trimEnd() : `${icon("context")}${P.ctxSecondary}${label(density, "CONTEXT:", "CTX", "◉")}${RESET}`;
  const prefix = cellWidth(tag) + 1;
  const full = startupLoad(state);
  const { mix } = ladderModel(state);
  const compactPct = compactAt > 0 ? (compactAt * 100) / max : undefined;
  const count = `${tokenCount(tokens)}/${tokenCount(max)}`;
  /** The row with one form of the text. The bar glyphs can draw a cell wider than the width asked for, so the row is measured: the startup cell goes first, then the bar narrows. */
  const draw = (text: string): string => {
    const room = content - prefix - (1 + text.length);
    const load = room - codepoints(full.plain) >= 6 ? full : { plain: "", cell: "" };
    const row = (barWidth: number, cell: string): string =>
      `${tag} ${renderContextBar(barWidth, rawPct, mix, modelBarColor(state.model), compactPct)} ${usageColor(rawPct)}${text}${RESET}${cell}`;
    let barWidth = Math.max(6, room - codepoints(load.plain)), cell = load.cell, line = row(barWidth, cell);
    if (cellWidth(line) > content && cell) { cell = ""; barWidth = Math.max(6, room); line = row(barWidth, cell); }
    while (cellWidth(line) > content && barWidth > 1) line = row(--barWidth, cell);
    return line;
  };
  // Fullest form first: tokens over the window with the percentage, the tokens alone, then the bare percentage.
  let line = "";
  for (const text of [`${count} ${display}%`, count, `${display}%`]) { line = draw(text); if (cellWidth(line) <= content) break; }
  return `${line}\n${separator(content, density)}`;
}
