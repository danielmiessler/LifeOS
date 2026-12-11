/**
 * @version 1.1.0.3
 * StartupContext.ts — what every LifeOS session starts with, in one place (2026-11-06).
 *
 * CLAUDE.md is gone. It used
 * to load the identity files and the Preferences through `@`-imports into every session. Each door now loads them
 * itself from this list:
 *   - the `lifeos` launcher appends `startupPrompt()` (the Constitution, then the identity files and the Preferences);
 *   - Tex and headless jobs append `startupPrompt()` too, with a door note that their own output contract governs the reply
 *     (since 2026-12-09, after a paired replay of real turns; `{ constitution: false }` remains for tests and a lean caller);
 *   - subagents get `subagentDigest()` through the SubagentStart hook, capped under Claude Code's 10,000 characters.
 * The statusline and HeaderMirror read STARTUP_FILES for the same list.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getClaudeDir } from "./Paths";

const ROOT = getClaudeDir();

/** Every session's startup files, in load order, relative to the config root. */
export const STARTUP_FILES = [
  "LIFEOS/CONSTITUTION.md",
  "LIFEOS/USER/PRINCIPAL/PRINCIPAL_IDENTITY.md",
  "LIFEOS/USER/DIGITAL_ASSISTANT/DA_IDENTITY.md",
  "LIFEOS/USER/CONFIG/PREFERENCES.md",
] as const;

/** Preferences sections a subagent must hold: how to commit, what never to touch, how code is written. */
export const SUBAGENT_SECTIONS = ["Repo conventions", "Environment", "Code invariants"] as const;
/** Claude Code saves SubagentStart context over 10,000 characters to a file the model is not asked to read. */
export const SUBAGENT_CAP = 9500;

/**
 * The principal's ceiling on turn-one context: the four startup files as the terminal door loads them (2026-11-10, /al
 * change 6, run ISA 20261110-al-changes ISC-10). Adding to the startup files was free and removing needed a yes, so they
 * only grew; the ceiling makes an addition name what leaves. It is one value in USER config, set at the size measured
 * when it landed, and {{PRINCIPAL_NAME}} may lower it. A public install has no such file, so it has no ceiling.
 */
export const TURN_ONE_CEILING_FILE = "LIFEOS/USER/CONFIG/startup-ceiling.json";

export type TurnOneCheck =
  | { status: "under"; chars: number; ceiling: number }
  | { status: "over"; chars: number; ceiling: number; message: string }
  | { status: "unset"; chars: number }
  | { status: "invalid"; chars: number; message: string };

/** True when the install has a CLAUDE.md. LifeOS ships none since 2026-11-08 (Release ISA ISC-48), so it is one the user wrote, taken to load the identity files and the Preferences itself. */
export function hasClaudeMd(root = ROOT): boolean {
  return existsSync(join(root, "CLAUDE.md"));
}

/**
 * The startup files a config-root CLAUDE.md actively `@`-imports (a bare `@path` line; a commented one does not load).
 * Only those are left to it: a CLAUDE.md the user wrote for their own reasons imports none, and the launcher still loads
 * every startup file (2026-11-09, Release ISA F11: existence alone used to suppress the identity files and the Preferences).
 */
export function claudeMdImports(root = ROOT): Set<string> {
  const path = join(root, "CLAUDE.md");
  if (!existsSync(path)) return new Set();
  const imported = new Set<string>();
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = line.match(/^@(\S+\.md)\s*$/);
    if (m && (STARTUP_FILES as readonly string[]).includes(m[1]!)) imported.add(m[1]!);
  }
  return imported;
}

/** A file's body the way an `@`-import delivered it: YAML frontmatter stripped. */
function body(text: string): string {
  return text.replace(/^---\n[\s\S]*?\n---\n/, "").trim();
}

/** One startup file as a door loads it (path marker, frontmatter stripped), or null when the file is absent. */
function loadedPart(root: string, rel: string): string | null {
  const path = join(root, rel);
  return existsSync(path) ? `<!-- ${rel} -->\n${body(readFileSync(path, "utf8"))}` : null;
}

/**
 * The startup files joined into one prompt. With the Constitution requested, throws when it or the Preferences is missing.
 * Over the turn-one ceiling it warns on stderr and still returns the prompt: the ceiling fails the tests, never a start.
 */
export function startupPrompt(opts: { root?: string; constitution?: boolean; lenient?: boolean } = {}): string {
  const root = opts.root ?? ROOT;
  // An install with a CLAUDE.md (the user's own; LifeOS ships none) is taken to @-import the identity files and the Preferences into
  // every session; loading them here too would load them twice. Only the Constitution is ours to add then.
  const viaClaudeMd = claudeMdImports(root);
  const files = STARTUP_FILES.filter((f) => f === "LIFEOS/CONSTITUTION.md" ? opts.constitution !== false : !viaClaudeMd.has(f));
  const parts: string[] = [];
  for (const rel of files) {
    const part = loadedPart(root, rel);
    if (part === null) {
      // The launcher refuses to start without its doctrine. Tex and jobs carry their own security sections and Rings checks in
      // code, so a root without the Preferences (a test root, a fresh install) still starts them.
      // `lenient` (Tex and jobs, which load the Constitution too since 2026-12-09) skips a missing file instead of refusing.
      if (opts.constitution !== false && !opts.lenient && (rel.endsWith("CONSTITUTION.md") || rel.endsWith("PREFERENCES.md"))) throw new Error(`StartupContext: ${rel} is missing`);
      continue;
    }
    parts.push(part);
  }
  warnOverCeiling(root);
  return parts.join("\n\n");
}

/**
 * Characters of turn-one context on the terminal door: all four startup files as loaded, whoever loads them (the launcher,
 * or a CLAUDE.md that `@`-imports some). Doors that load fewer (Tex and jobs leave out the Constitution) are under it.
 */
export function turnOneChars(root = ROOT): number {
  return STARTUP_FILES.map((rel) => loadedPart(root, rel)).filter((p): p is string => p !== null).join("\n\n").length;
}

/** Each startup file's share of turn one, largest first, for the over-ceiling message. */
function largestParts(root: string): string {
  return STARTUP_FILES.map((rel) => [rel.split("/").pop()!, loadedPart(root, rel)?.length ?? 0] as const)
    .filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1])
    .map(([f, n]) => `${f} ${n.toLocaleString("en-US")}`).join(", ");
}

/**
 * Turn-one size against the ceiling in TURN_ONE_CEILING_FILE. Never throws: a read or parse failure is an `invalid`
 * result carrying the error, because this runs on every session start.
 */
export function turnOneCheck(root = ROOT): TurnOneCheck {
  let chars = 0;
  try {
    chars = turnOneChars(root);
    const path = join(root, TURN_ONE_CEILING_FILE);
    if (!existsSync(path)) return { status: "unset", chars };
    const value = (JSON.parse(readFileSync(path, "utf8")) as { turn_one_chars?: unknown } | null)?.turn_one_chars;
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
      return { status: "invalid", chars, message: `StartupContext: ${TURN_ONE_CEILING_FILE} needs "turn_one_chars" as a positive whole number of characters (found ${JSON.stringify(value)}); the turn-one ceiling is not being held` };
    }
    if (chars <= value) return { status: "under", chars, ceiling: value };
    const n = (x: number) => x.toLocaleString("en-US");
    return {
      status: "over", chars, ceiling: value,
      message: `StartupContext: turn-one context is ${n(chars)} characters, over the ${n(value)} ceiling in ${TURN_ONE_CEILING_FILE} by ${n(chars - value)}. ` +
        `An addition to the startup files must name what leaves: cut or move at least ${n(chars - value)} characters out of them in the same change (largest: ${largestParts(root)}). Only the principal raises the ceiling.`,
    };
  } catch (e) {
    return { status: "invalid", chars, message: `StartupContext: the turn-one ceiling check failed (${String((e as Error)?.message ?? e)}); the ceiling is not being held` };
  }
}

/** Runtime leg of the ceiling: a warning on stderr when turn one is over it or the value is unusable. Never throws. */
function warnOverCeiling(root: string): void {
  try {
    const check = turnOneCheck(root);
    if (check.status === "over" || check.status === "invalid") process.stderr.write(`${check.message}\n`);
  } catch { /* a warning that cannot be written must not stop a session from starting */ }
}

/** Writes the full startup prompt to a private file and returns its path, for `--append-system-prompt-file`. */
export function writeStartupPrompt(root = ROOT): string {
  const out = join(root, "LIFEOS", "MEMORY", "STATE", "startup-prompt.md");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, startupPrompt({ root }), { mode: 0o600 });
  return out;
}

/** Thrown by subagentDigest when a Preferences heading it needs is gone (a rename, a merge). `digest` holds what the sections that were found build. */
export class DigestHeadingMissing extends Error {
  constructor(readonly missing: string[], readonly digest: string) {
    super(`StartupContext: PREFERENCES.md lacks the heading ${missing.map((n) => `"## ${n}"`).join(", ")} that subagentDigest requires (it needs ${SUBAGENT_SECTIONS.map((n) => `"## ${n}"`).join(", ")}); restore the heading or update SUBAGENT_SECTIONS`);
    this.name = "DigestHeadingMissing";
  }
}

/**
 * The rules a subagent needs, from Preferences, under SUBAGENT_CAP. Name sections
 * that do not fit. A missing required heading throws DigestHeadingMissing with
 * the sections found so far in its `.digest`.
 */
/** AgentSystem.md § Builder contract, the one home of the rules every building or reviewing subagent works to (Agents ISC-97). */
export function builderContract(root = ROOT): string {
  const path = join(root, "LIFEOS/DOCUMENTATION/Agents/AgentSystem.md");
  if (!existsSync(path)) throw new Error(`StartupContext: ${path} is missing; the builder contract has no home`);
  const section = readFileSync(path, "utf8").split(/\n(?=## )/).find((s) => /^## Builder contract\s*$/m.test(s.split("\n")[0]!));
  if (!section) throw new Error("StartupContext: AgentSystem.md has no ## Builder contract section");
  return section.trim();
}

export function subagentDigest(root = ROOT): string {
  if (claudeMdImports(root).has("LIFEOS/USER/CONFIG/PREFERENCES.md")) return builderContract(root); // subagents load CLAUDE.md and its imports themselves
  const path = join(root, "LIFEOS/USER/CONFIG/PREFERENCES.md");
  if (!existsSync(path)) throw new Error(`StartupContext: LIFEOS/USER/CONFIG/PREFERENCES.md is missing under ${root}; subagentDigest has nothing to read`);
  const prefs = readFileSync(path, "utf8");
  const sections = new Map(prefs.split(/\n(?=## )/).map((s) => [s.split("\n")[0]!.replace(/^## /, "").trim(), s.trim()]));
  let out = "LifeOS rules for this subagent, from the principal's Preferences (the main session holds the rest):";
  const left: string[] = [];
  const missing: string[] = [];
  for (const name of SUBAGENT_SECTIONS) {
    const s = sections.get(name);
    if (!s) { missing.push(name); continue; }
    if (out.length + s.length + 2 > SUBAGENT_CAP) { left.push(name); continue; }
    out += `\n\n${s}`;
  }
  if (left.length) out += `\n\n(Not included for size: ${left.join(", ")}; read LIFEOS/USER/CONFIG/PREFERENCES.md.)`;
  if (missing.length) throw new DigestHeadingMissing(missing, out);
  return `${out}\n\n${builderContract(root)}`;
}

if (import.meta.main) {
  const cmd = process.argv[2];
  if (cmd === "write") console.log(writeStartupPrompt());
  else if (cmd === "digest") console.log(subagentDigest());
  else if (cmd === "sizes") {
    const check = turnOneCheck();
    console.log(JSON.stringify({ startup: startupPrompt().length, tex: startupPrompt({ constitution: false }).length, digest: subagentDigest().length, turn_one: check.chars, ceiling: "ceiling" in check ? check.ceiling : null, ceiling_status: check.status }));
  } else if (cmd === "ceiling") {
    // The gate leg for /ic and scripts: exit 1 when turn one is over the ceiling or the value is unusable.
    const check = turnOneCheck();
    console.log(JSON.stringify(check));
    process.exit(check.status === "over" || check.status === "invalid" ? 1 : 0);
  } else { console.error("usage: StartupContext.ts write|digest|sizes|ceiling"); process.exit(2); }
}
