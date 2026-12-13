/**
 * fast-scan-core.ts — finds a recursive grep or a tree-walking find in a Bash command and names its rg / fd form
 * (FUNCTIONHOOKS ISA F19: ISC-1523..1527; machine-overload ISA ISC-11).
 *
 * The hook refuses such a command and names the replacement instead of rewriting it, because grep and rg, find and fd
 * do not share every flag or default (the same reasoning as the npm-to-bun refusal, FUNCTIONHOOKS Decisions 2026-12-09).
 * So a find is refused only when its whole expression has an exact fd form; anything fd cannot say runs as written.
 *
 * The tokenizer is light on purpose: quotes, escapes, heredoc bodies, comments, redirections and the operators that
 * start a new command (; & && || | ( ) $( and backtick) are understood, so text that is only data is never read as a
 * command, and a `"$(…)"` or backtick inside double quotes is scanned as the command it is. A word keeps its raw text,
 * so the named command keeps the original quoting and every other part byte for byte. What it cannot resolve (a heredoc
 * delimiter mixing quoted and bare parts, a heredoc that never ends, an unclosed quote or substitution) marks the scan
 * unsure, and an unsure command is never refused (Sol audit 2026-12-12, finding 9).
 *
 * A refusal names only a command that matches the same things (Sol audit 2026-12-12, finding 10): rg and fd are told to
 * search hidden and gitignored files as grep -r and find do, `--` stays where it was, fd globs are case-sensitive for
 * `-name`, and any pattern, flag or predicate whose meaning differs leaves the command to run as written.
 */

export interface Word { raw: string; value: string; start: number; end: number }
interface Segment { words: Word[]; redirects: string[] }

const SEP = new Set([";", "&", "|", "(", ")", "\n", "`"]);

/** Splits a command into simple-command segments of words, skipping quoted data, heredoc bodies and comments. Never throws. */
export function segments(cmd: string): Segment[] {
  return scan(cmd).segs;
}

/** The index just past the `)` closing a `$(` whose body starts at `from`, or -1 when it never closes. */
function closeParen(cmd: string, from: number): number {
  let depth = 1, i = from;
  while (i < cmd.length) {
    const c = cmd[i]!;
    if (c === "\\") { i += 2; continue; }
    if (c === "'") { const e = cmd.indexOf("'", i + 1); if (e < 0) return -1; i = e + 1; continue; }
    if (c === '"') { i++; while (i < cmd.length && cmd[i] !== '"') i += cmd[i] === "\\" ? 2 : 1; if (i >= cmd.length) return -1; i++; continue; }
    if (c === "(") depth++;
    if (c === ")" && --depth === 0) return i + 1;
    i++;
  }
  return -1;
}

/** A heredoc delimiter word's value, or null when it mixes quoted and bare parts or holds an expansion. */
function heredocDelim(word: string): string | null {
  let m = /^'([^']*)'$/.exec(word); if (m) return m[1]!;
  m = /^"([^"$`\\]*)"$/.exec(word); if (m) return m[1]!;
  m = /^\\?([^'"\\$`]+)$/.exec(word); if (m) return m[1]!;
  return null;
}

/** The segments of a command and whether any part of it could not be resolved. */
function scan(cmd: string): { segs: Segment[]; unsure: boolean } {
  const out: Segment[] = [];
  let unsure = false;
  /** A command nested in double quotes: scanned on its own, positions moved back into this command. */
  const nested = (from: number, to: number) => {
    const inner = scan(cmd.slice(from, to));
    if (inner.unsure) unsure = true;
    for (const s of inner.segs) out.push({ words: s.words.map((w) => ({ ...w, start: w.start + from, end: w.end + from })), redirects: s.redirects });
  };
  let seg: Segment = { words: [], redirects: [] };
  let raw = "", value = "", start = -1;
  let skipTarget = false;
  let redirectOp = "";
  const heredocs: { delim: string; strip: boolean }[] = [];
  const endWord = (at: number) => {
    if (start < 0) return;
    const w: Word = { raw, value, start, end: at };
    if (skipTarget) { seg.redirects.push(redirectOp + raw); skipTarget = false; }
    else seg.words.push(w);
    raw = ""; value = ""; start = -1;
  };
  const endSeg = () => { if (seg.words.length) out.push(seg); seg = { words: [], redirects: [] }; };
  let i = 0;
  while (i < cmd.length) {
    const c = cmd[i]!;
    if (c === "\n") {
      endWord(i); endSeg();
      i++;
      // A pending heredoc's body starts on the next line and runs to its delimiter line.
      while (heredocs.length) {
        const h = heredocs.shift()!;
        let ended = false;
        while (i < cmd.length) {
          const nl = cmd.indexOf("\n", i);
          const line = cmd.slice(i, nl < 0 ? cmd.length : nl);
          i = nl < 0 ? cmd.length : nl + 1;
          if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim) { ended = true; break; }
        }
        if (!ended) unsure = true;
      }
      continue;
    }
    if (c === " " || c === "\t") { endWord(i); i++; continue; }
    if (c === "#" && start < 0) { while (i < cmd.length && cmd[i] !== "\n") i++; continue; }
    if (c === "$" && cmd[i + 1] === "(" && cmd[i + 2] !== "(") { endWord(i); endSeg(); i += 2; continue; }
    if (c === "&" && cmd[i + 1] === ">") {
      endWord(i);
      let j = i + 2; if (cmd[j] === ">") j++;
      redirectOp = cmd.slice(i, j); skipTarget = true; i = j; continue;
    }
    if (c === "<" || c === ">") {
      let fdNum = "";
      if (start >= 0 && /^\d+$/.test(raw)) { fdNum = raw; raw = ""; value = ""; start = -1; } else endWord(i);
      if (c === "<" && cmd[i + 1] === "<" && cmd[i + 2] !== "<") {
        let j = i + 2; const strip = cmd[j] === "-"; if (strip) j++;
        while (cmd[j] === " " || cmd[j] === "\t") j++;
        const m = /^(?:'[^']*'|"[^"]*"|\\.|[^\s;&|()<>'"\\])+/.exec(cmd.slice(j));
        const delim = m ? heredocDelim(m[0]) : null;
        if (!m || delim === null) { unsure = true; break; }
        heredocs.push({ delim, strip }); seg.redirects.push(cmd.slice(i, j + m[0].length)); i = j + m[0].length; continue;
      }
      let j = i + 1;
      while (cmd[j] === "<" || cmd[j] === ">" || cmd[j] === "|") j++;
      if (cmd[j] === "&") j++;
      redirectOp = fdNum + cmd.slice(i, j);
      // `>&1`, `>&-` carry their target in the operator.
      if (/&$/.test(redirectOp) && /^[\d-]/.test(cmd[j] ?? "")) { let k = j; while (/[\d-]/.test(cmd[k] ?? "")) k++; seg.redirects.push(fdNum + cmd.slice(i, k)); i = k; continue; }
      skipTarget = true; i = j; continue;
    }
    if (SEP.has(c)) { endWord(i); endSeg(); i++; continue; }
    if (start < 0) start = i;
    if (c === "'") {
      const e = cmd.indexOf("'", i + 1); if (e < 0) unsure = true;
      const stop = e < 0 ? cmd.length : e;
      value += cmd.slice(i + 1, stop); raw += cmd.slice(i, stop + 1); i = stop + 1; continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < cmd.length && cmd[j] !== '"') {
        if (cmd[j] === "\\" && j + 1 < cmd.length && '"\\$`\n'.includes(cmd[j + 1]!)) { value += cmd[j + 1]; j += 2; continue; }
        if (cmd[j] === "$" && cmd[j + 1] === "(" && cmd[j + 2] !== "(") {
          const close = closeParen(cmd, j + 2);
          if (close < 0) { unsure = true; j = cmd.length; break; }
          nested(j + 2, close - 1); value += cmd.slice(j, close); j = close; continue;
        }
        if (cmd[j] === "`") {
          let k = j + 1; while (k < cmd.length && cmd[k] !== "`") k += cmd[k] === "\\" ? 2 : 1;
          if (k >= cmd.length) { unsure = true; j = cmd.length; break; }
          nested(j + 1, k); value += cmd.slice(j, k + 1); j = k + 1; continue;
        }
        value += cmd[j]; j++;
      }
      if (j >= cmd.length) unsure = true;
      raw += cmd.slice(i, j + 1); i = j + 1; continue;
    }
    if (c === "\\" && i + 1 < cmd.length) { value += cmd[i + 1]; raw += cmd.slice(i, i + 2); i += 2; continue; }
    value += c; raw += c; i++;
  }
  endWord(cmd.length); endSeg();
  return { segs: out, unsure };
}

const basename = (s: string): string => s.replace(/^.*\//, "");
const KEYWORDS = new Set(["!", "{", "}", "if", "then", "else", "elif", "do", "while", "until", "time", "exec", "command", "builtin", "nohup", "noglob"]);

/** The index of the word that names the program, past assignments, shell keywords and the usual wrappers; -1 when none. */
export function programIndex(words: Word[]): number {
  let i = 0;
  while (i < words.length) {
    const v = words[i]!.value, raw = words[i]!.raw;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw) || KEYWORDS.has(v)) { i++; continue; }
    if (v === "sudo" || v === "env") { i++; while (i < words.length && (words[i]!.value.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!.raw))) i++; continue; }
    if (v === "nice") { i++; if (words[i]?.value === "-n") i += 2; else if (/^-\d+$/.test(words[i]?.value ?? "")) i++; continue; }
    if (v === "timeout" || v === "gtimeout") { i++; while (i < words.length && words[i]!.value.startsWith("-")) i++; i++; continue; }
    return i;
  }
  return -1;
}

/** A shell word for a value we build: bare when safe, else single-quoted. */
export const sq = (v: string): string => /^[A-Za-z0-9_\/.,:=@%+^-]+$/.test(v) ? v : "'" + v.replace(/'/g, "'\\''") + "'";

export interface Replacement { start: number; end: number; text: string; notes: string[] }

/* ── grep ────────────────────────────────────────────────────────────────── */

const GREP = new Set(["grep", "egrep", "fgrep", "ggrep"]);
const GREP_SHORT_ARG = new Set(["e", "f", "A", "B", "C", "m", "d", "D"]);
// -R follows symlinks in GNU grep and in ugrep, which is `grep` on this Mac, as rg -L does.
const GREP_SHORT: Record<string, string | null> = {
  n: "-n", i: "-i", y: "-i", l: "-l", L: "--files-without-match", c: "--count --include-zero", v: "-v", w: "-w", x: "-x", o: "-o",
  h: "--no-filename", H: "-H", s: "--no-messages", q: "-q", F: "-F", P: "-P", a: "-a", E: null, G: null, r: null, R: "-L",
};
const GREP_LONG: Record<string, string | null> = {
  "line-number": "-n", "ignore-case": "-i", "files-with-matches": "-l", "files-without-match": "--files-without-match",
  count: "--count --include-zero", "invert-match": "-v", "word-regexp": "-w", "line-regexp": "-x", "only-matching": "-o",
  "no-filename": "--no-filename", "with-filename": "-H", "no-messages": "--no-messages", quiet: "-q", silent: "-q",
  "fixed-strings": "-F", "perl-regexp": "-P", text: "-a", "extended-regexp": null, "basic-regexp": null,
  recursive: null, "dereference-recursive": "-L",
};
const plainGlob = (v: string): boolean => !v.includes("/") && !/[{}\\]/.test(v);
const GREP_LONG_ARG: Record<string, (v: string) => string | null | undefined> = {
  regexp: (v) => "-e " + sq(v), "after-context": (v) => "-A " + sq(v), "before-context": (v) => "-B " + sq(v),
  context: (v) => "-C " + sq(v), "max-count": (v) => "-m " + sq(v),
  include: (v) => plainGlob(v) ? "-g " + sq(v) : undefined, exclude: (v) => plainGlob(v) ? "-g " + sq("!" + v) : undefined,
  "exclude-dir": (v) => plainGlob(v) ? "-g " + sq("!" + v + "/") : undefined,
  directories: (v) => v === "recurse" || v === "read" ? null : undefined,
};

/** Text the shell expands before grep sees it: outside single quotes, a $ or a backtick. */
const expands = (raw: string): boolean => /[$`]/.test(raw.replace(/'[^']*'/g, ""));

/** Whether rg reads this pattern as grep does in the given syntax (G basic, E extended, F fixed, P perl). */
function samePattern(value: string, kind: string): boolean {
  if (kind === "F" || kind === "P") return true;
  if (/\\[0-9<>]/.test(value)) return false; // back-references and GNU word edges: rg has neither
  if (kind === "E") return true;
  // Basic regex: + ? | { } ( ) are literal, and their escaped forms are operators; rg reads both the other way round.
  if (/[+?|{}()]/.test(value)) return false;
  if (/\\[^.*[\]^$\\/]/.test(value)) return false;
  return !/^\^?\*/.test(value);
}

function grepToRg(words: Word[], p: number): { rg: string; notes: string[] } | null {
  const prog = basename(words[p]!.value);
  let recursive = false, kind = prog === "egrep" ? "E" : prog === "fgrep" ? "F" : "G", patternFile = false, sure = true;
  const flags: string[] = prog === "fgrep" ? ["-F"] : [];
  const before: Word[] = [], after: Word[] = [];
  const patterns: Word[] = [];
  let i = p + 1, ended = false, eGiven = false;
  while (i < words.length) {
    const w = words[i]!, v = w.value;
    if (ended || v === "-" || !v.startsWith("-")) { (ended ? after : before).push(w); i++; continue; }
    if (v === "--") { ended = true; i++; continue; }
    if (v.startsWith("--")) {
      const eq = v.indexOf("=");
      const name = v.slice(2, eq < 0 ? undefined : eq);
      if (name === "recursive" || name === "dereference-recursive") recursive = true;
      if (name === "file") { patternFile = true; i += eq >= 0 ? 1 : 2; continue; }
      if (name in GREP_LONG_ARG) {
        const argWord = eq >= 0 ? null : words[i + 1] ?? null;
        const arg = eq >= 0 ? v.slice(eq + 1) : argWord?.value ?? "";
        if (name === "directories" && arg === "recurse") recursive = true;
        if (name === "regexp") { eGiven = true; patterns.push(argWord ?? { raw: sq(arg), value: arg, start: w.start, end: w.end }); }
        const mapped = GREP_LONG_ARG[name]!(arg);
        if (mapped === undefined) sure = false; else if (mapped) flags.push(mapped);
        i += eq >= 0 ? 1 : 2; continue;
      }
      if (name in GREP_LONG) {
        if (name === "extended-regexp") kind = "E"; if (name === "fixed-strings") kind = "F"; if (name === "perl-regexp") kind = "P"; if (name === "basic-regexp") kind = "G";
        const mapped = GREP_LONG[name]; if (mapped) flags.push(mapped);
      } else sure = false;
      i++; continue;
    }
    // A cluster of short flags; a flag that takes an argument ends the cluster.
    let j = 1, consumed = 1;
    while (j < v.length) {
      const c = v[j]!;
      if (GREP_SHORT_ARG.has(c)) {
        const attached = v.slice(j + 1);
        const argWord: Word = attached ? { raw: sq(attached), value: attached, start: w.start, end: w.end } : words[i + 1] ?? { raw: "", value: "", start: w.end, end: w.end };
        if (!attached) consumed = 2;
        if (c === "d") { if (argWord.value === "recurse") recursive = true; else if (argWord.value !== "read") sure = false; }
        else if (c === "D") sure = false;
        else if (c === "f") patternFile = true;
        else { flags.push("-" + c + " " + argWord.raw); if (c === "e") { eGiven = true; patterns.push(argWord); } }
        break;
      }
      if (c === "r" || c === "R") recursive = true;
      if (c === "E" || c === "F" || c === "P" || c === "G") kind = c;
      if (c in GREP_SHORT) { const mapped = GREP_SHORT[c]; if (mapped) flags.push(mapped); }
      else sure = false;
      j++;
    }
    i += consumed;
  }
  if (!recursive || !sure || patternFile) return null;
  // Without -e, the first operand is the pattern; the rest are paths.
  const operands = [...before, ...after];
  if (!eGiven && operands.length) patterns.push(operands[0]!);
  if (!patterns.length || patterns.some((w) => expands(w.raw) || !samePattern(w.value, kind))) return null;
  const parts = ["rg", ...new Set(flags), "--hidden", "--no-ignore", ...before.map((w) => w.raw)];
  if (ended) parts.push("--");
  parts.push(...after.map((w) => w.raw));
  return { rg: parts.join(" "), notes: ["--hidden --no-ignore make rg search every file grep -r did; drop them to skip hidden and gitignored files, usually what you want", "rg skips binary files that grep -r reports as matching"] };
}

/* ── find ────────────────────────────────────────────────────────────────── */

const FIND = new Set(["find", "gfind"]);
const FD_TYPES: Record<string, string> = { f: "f", d: "d", l: "l" };
/** A find -name glob that fd's glob reads the same way: no path, brace, escape or double star. */
const sameGlob = (v: string): boolean => !v.includes("/") && !/[{}\\]|\*\*/.test(v);

/**
 * The fd form of a find, or null when it does not walk a tree or fd would list different paths: an expression fd cannot
 * say exactly, or one that lets find list a start path, which fd never lists.
 */
function findToFd(words: Word[], p: number, isFile: (path: string) => boolean): { fd: string; notes: string[] } | null {
  const flags: string[] = [];
  let i = p + 1;
  while (i < words.length && /^-[HLP]$/.test(words[i]!.value)) { if (words[i]!.value === "-L") flags.push("-L"); i++; }
  const paths: Word[] = [];
  while (i < words.length && !words[i]!.value.startsWith("-") && words[i]!.value !== "!" && words[i]!.value !== "(") paths.push(words[i++]!);
  if (paths.length && paths.every((w) => isFile(w.value))) return null;
  let pattern: string | null = null, minDepth = 0;
  const types: string[] = [];
  while (i < words.length) {
    const v = words[i]!.value;
    if (v === "-print" || v === "-a" || v === "-and") { i++; continue; }
    if (v === "-print0") { flags.push("-0"); i++; continue; }
    if (v === "-follow") { flags.push("-L"); i++; continue; }
    if (v === "-xdev" || v === "-mount") { flags.push("--one-file-system"); i++; continue; }
    if (v === "-empty") { flags.push("-t e"); i++; continue; }
    if (v === "-name" || v === "-iname") {
      const a = words[i + 1]; if (!a || pattern !== null || expands(a.raw) || !sameGlob(a.value)) return null;
      // fd is smart-case: a lowercase glob would also match upper case, so -name says -s.
      flags.push(v === "-name" ? "-s" : "-i"); pattern = a.raw; i += 2; continue;
    }
    if (v === "-type") {
      const a = words[i + 1]; if (!a || types.length) return null;
      const ts = a.value.split(",");
      if (!ts.every((t) => t in FD_TYPES)) return null;
      for (const t of ts) { types.push(t); flags.push("-t " + FD_TYPES[t]); }
      i += 2; continue;
    }
    if (v === "-maxdepth" || v === "-mindepth") {
      const a = words[i + 1]; if (!a || !/^\d+$/.test(a.value)) return null;
      if (v === "-maxdepth") flags.push("-d " + a.value);
      else { minDepth = Number(a.value); if (minDepth > 1) flags.push("--min-depth " + a.value); }
      i += 2; continue;
    }
    return null;
  }
  // find lists a start path that matches; fd never does. Equal only when no start path can match.
  if (minDepth < 1 && !(types.length && !types.includes("d"))) return null;
  const parts = ["fd", "-H", "-I", ...new Set(flags)];
  if (pattern) parts.push("-g", pattern); else parts.push(".");
  parts.push(...(paths.length ? paths.map((w) => w.raw) : ["."]));
  return { fd: parts.join(" "), notes: ["-H -I make fd list every path find did; drop them to skip hidden and gitignored files, usually what you want"] };
}

/* ── The scan ────────────────────────────────────────────────────────────── */

/** Every recursive grep and tree-walking find in the command, with its replacement; [] when none, when any part of the command could not be resolved, or on any error. */
export function slowScans(command: string, isFile: (path: string) => boolean): Replacement[] {
  try {
    const found: Replacement[] = [];
    const { segs, unsure } = scan(command);
    if (unsure) return [];
    for (const seg of segs) {
      const p = programIndex(seg.words);
      if (p < 0) continue;
      const prog = basename(seg.words[p]!.value);
      const last = seg.words[seg.words.length - 1]!;
      const tail = seg.redirects.filter((r) => { const at = command.indexOf(r, seg.words[p]!.start); return at >= 0 && at < last.end; });
      const span = { start: seg.words[p]!.start, end: last.end };
      if (GREP.has(prog)) {
        const g = grepToRg(seg.words, p);
        if (g) found.push({ ...span, text: [g.rg, ...tail].join(" "), notes: g.notes });
      } else if (FIND.has(prog)) {
        const f = findToFd(seg.words, p, isFile);
        if (f) found.push({ ...span, text: [f.fd, ...tail].join(" "), notes: f.notes });
      }
    }
    return found;
  } catch {
    return [];
  }
}

/** The command with every replacement put in place; every other byte stays as written. */
export function applyReplacements(command: string, reps: Replacement[]): string {
  let out = command;
  for (const r of [...reps].sort((a, b) => b.start - a.start)) out = out.slice(0, r.start) + r.text + out.slice(r.end);
  return out;
}

/** The refusal reason for a command, or null when it runs no recursive grep and no tree-walking find. */
export function slowScanRefusal(command: string, isFile: (path: string) => boolean): string | null {
  const reps = slowScans(command, isFile);
  if (!reps.length) return null;
  const notes = [...new Set(reps.flatMap((r) => r.notes))];
  return [
    "Refused: a recursive grep or a find that walks a tree is slow on this Mac; LifeOS runs rg and fd instead (machine-overload ISA ISC-11). Nothing else in the command changes. Run this:",
    applyReplacements(command, reps),
    ...notes.map((n) => "Note: " + n + "."),
  ].join("\n");
}
