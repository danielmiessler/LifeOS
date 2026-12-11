/**
 * rm-guard-core.ts — ISC-212 guarded rm, as a pure function (no imports, no I/O).
 *
 * Claude Code asks before any `rm` whose path starts with a variable that could be empty
 * (`rm -f $S/*.png` would become `rm -f /*.png`), and its own fix is `"${S:?}"`. This writes that fix in, so an
 * empty variable fails the command instead of deleting from the root. Only an `rm` at command position in real
 * shell code is touched; quoted text and heredocs are data. Run by a PreToolUse command hook (moved out of the
 * LifeOSHooks plugin, FUNCTIONHOOKS ISA ISC-281).
 */

/** `text` with the inside of every quoted string and heredoc body turned to spaces, same length, so positions still line up. */
function blankShellData(text: string): string {
  const spaces = (s: string) => s.replace(/[^\n]/g, " ");
  return text
    .replace(/(<<-?\s*(['"]?)(\w+)\2[^\n]*\n)([\s\S]*?)(\n\s*\3\s*(?:\n|$))/g, (_m, open: string, _q: string, _t: string, body: string, close: string) => open + spaces(body) + close)
    .replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, (q) => q[0] + spaces(q.slice(1, -1)) + q[q.length - 1]);
}

/** A command word, not a word inside an argument: the start of the line or of a `;`, `&&`, `||`, `|`, `(` or new line. */
const AT_COMMAND = String.raw`(^|[;&|(\n]\s*)`;

export function guardRmVars(command: string): string | null {
  const blank = blankShellData(command);
  const rmAt = new RegExp(AT_COMMAND + String.raw`(?:sudo\s+)?rm\b`, "g");
  const ranges: Array<[number, number]> = [];
  for (const m of blank.matchAll(rmAt)) {
    const start = m.index! + m[1]!.length;
    const rest = blank.slice(start);
    const end = rest.search(/[;&|\n)]/);
    ranges.push([start, end < 0 ? blank.length : start + end]);
  }
  if (!ranges.length) return null;
  const NAME = String.raw`([A-Za-z_]\w*)`;
  // A bare $NAME or ${NAME} at the start of a word (unquoted, or opening a double-quoted word), followed by a path,
  // a space or the end. `${NAME:?}`, `${NAME:-x}` and positional or special parameters are left as written.
  const fix = (seg: string) => seg
    .replace(new RegExp(String.raw`(^|\s)\$(?:\{${NAME}\}|${NAME})(?=[/\s]|$)`, "g"), (_m, pre: string, a?: string, b?: string) => `${pre}"\${${a ?? b}:?}"`)
    .replace(new RegExp(String.raw`(^|\s)"\$(?:\{${NAME}\}|${NAME})(?=[/"])`, "g"), (_m, pre: string, a?: string, b?: string) => `${pre}"\${${a ?? b}:?}`);
  let out = "";
  let at = 0;
  for (const [s0, e0] of ranges) { out += command.slice(at, s0) + fix(command.slice(s0, e0)); at = e0; }
  out += command.slice(at);
  return out === command ? null : out;
}
