/**
 * @version 1.1.2.0
 * StartupContext.ts — what every LifeOS session starts with, in one place (2026-11-06).
 *
 * CLAUDE.md is gone. It used
 * to load the identity files and the Preferences through `@`-imports into every session. Each door now loads them
 * itself from this list:
 *   - the `lifeos` launcher appends `startupPrompt()` (the Constitution, then the identity files and the Preferences);
 *   - Tex and headless jobs append `startupPrompt()` too, with a door note that their own output contract governs the reply
 *     (since 2026-12-09, after a paired replay of real turns; `{ constitution: false }` remains for tests and a lean caller);
 *   - subagents get `subagentDigest()` through the SubagentStart hook, capped under Claude Code's 10,000 characters: the
 *     agent card (AgentSystem.md § Agent card, which Worker.ts adds to every worker brief and ask too), the Preferences
 *     sections that fit, and the builder contract;
 *   - every fast voice (the desk, the phone app, the call, a guest body) gets {{DA_NAME}}'s identity sections from
 *     `fastVoiceIdentity()`, cut from the identity file by a heading list in USER config (2026-12-11, One {{DA_NAME}} ISC-28).
 * The statusline and HeaderMirror read STARTUP_FILES for the same list.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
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
/**
 * Which sections go in first when the cap cannot hold all three beside the agent card and the builder contract: how code
 * is written and what never to touch before how to commit, since the builder contract tells a subagent never to commit.
 */
export const SUBAGENT_FIT_ORDER = ["Code invariants", "Environment", "Repo conventions"] as const satisfies readonly (typeof SUBAGENT_SECTIONS)[number][];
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
  // The headless doors (jobs, and Tex, which runs jobs' shape) carry the agent card too (Agents ISC-1124). The terminal door
  // does not: its turn one already holds the Constitution and Preferences the card is drawn from, and the turn-one ceiling
  // takes no addition without a cut. A root without the agents doc skips it.
  if (opts.lenient) { try { parts.push(agentCard(root)); } catch { /* no AgentSystem.md here: nothing to add */ } }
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
/** One `## <heading>` section of AgentSystem.md, trimmed; throws when the file or the section is gone. */
function agentDocSection(root: string, heading: string, role: string): string {
  const path = join(root, "LIFEOS/DOCUMENTATION/Agents/AgentSystem.md");
  if (!existsSync(path)) throw new Error(`StartupContext: ${path} is missing; the ${role} has no home`);
  const section = readFileSync(path, "utf8").split(/\n(?=## )/).find((s) => s.split("\n")[0]!.trim() === `## ${heading}`);
  if (!section) throw new Error(`StartupContext: AgentSystem.md has no ## ${heading} section`);
  return section.trim();
}

/** AgentSystem.md § Builder contract, the one home of the rules every building or reviewing subagent works to (Agents ISC-97). */
export function builderContract(root = ROOT): string {
  return agentDocSection(root, "Builder contract", "builder contract");
}

/** AgentSystem.md § Agent card: what every agent we start, of any lab, is told about the system and its tools (Agents ISC-1124). */
export function agentCard(root = ROOT): string {
  return agentDocSection(root, "Agent card", "agent card");
}

/** The install the card's paths name: the real directory, never an account slot's view of it, which can be pruned. */
function installDir(): string {
  try { return dirname(realpathSync(join(ROOT, "LIFEOS"))); } catch { return ROOT; }
}

/** The line that opens the card after a task; also how a run that already carries the card is recognized. */
export const AGENT_CARD_LEAD = "Context for this run, not part of the task: the system you are running in and the tools it gives you.";
/** Said after the card on a Fleet run, where nothing of the install exists on the machine. */
export const FLEET_CARD_NOTE = "This run is on a Fleet machine, where none of the paths above exist. Copies of the Constitution and the Preferences, taken from the install when this run started, are in `../context/` from your task folder (`CONSTITUTION.md`, `PREFERENCES.md`): read the sections your task touches before you act on them. Nothing else of the system is here; name in your report anything you needed that was not.";

/**
 * What a delegated model actually receives: its task unchanged, then the agent card, marked as context (Agents ISC-1124).
 * CodexProgress.ts and GeminiProgress.ts apply it to every prompt they run, so no caller can leave it out. `~/.claude`
 * becomes the install's real path, because a Google run's HOME is its own run home where `~` names nothing of ours; a
 * Fleet run keeps `~/.claude` and is told the install is not there. A prompt that already carries the card is returned
 * as it is. Pure given the card.
 */
export function withAgentCard(task: string, o: { card?: string; claudeDir?: string; remote?: boolean } = {}): string {
  if (task.includes(AGENT_CARD_LEAD)) return task;
  const card = (o.card ?? agentCard()).split("~/.claude").join(o.remote ? "~/.claude" : (o.claudeDir ?? installDir()));
  return `${task.trimEnd()}\n\n---\n\n${AGENT_CARD_LEAD}\n\n${card}${o.remote ? `\n\n${FLEET_CARD_NOTE}` : ""}\n`;
}

/**
 * The card first, then the Preferences sections that fit under SUBAGENT_CAP in SUBAGENT_FIT_ORDER, then the builder
 * contract. The card and the contract always go in; a section that does not fit is named with the command that loads
 * it. A missing required heading throws DigestHeadingMissing with what the found sections build in its `.digest`.
 */
export function subagentDigest(root = ROOT): string {
  const contract = builderContract(root);
  const card = agentCard(root);
  if (claudeMdImports(root).has("LIFEOS/USER/CONFIG/PREFERENCES.md")) return `${card}\n\n${contract}`; // subagents load CLAUDE.md and its imports themselves
  const path = join(root, "LIFEOS/USER/CONFIG/PREFERENCES.md");
  if (!existsSync(path)) throw new Error(`StartupContext: LIFEOS/USER/CONFIG/PREFERENCES.md is missing under ${root}; subagentDigest has nothing to read`);
  const prefs = readFileSync(path, "utf8");
  const sections = new Map(prefs.split(/\n(?=## )/).map((s) => [s.split("\n")[0]!.replace(/^## /, "").trim(), s.trim()]));
  const head = "LifeOS rules for this subagent, from the principal's Preferences (the main session holds the rest):";
  const missing = SUBAGENT_SECTIONS.filter((n) => !sections.has(n));
  const note = (left: string[]) => left.length ? `(Not included for size: ${left.join(", ")}; load one with \`bun ~/.claude/LIFEOS/TOOLS/SystemContext.ts load preferences "<heading>"\`.)` : "";
  // Room for the card, the head, the contract and the longest possible note, so the whole digest stays under the cap.
  let room = SUBAGENT_CAP - [card, head, contract, note([...SUBAGENT_SECTIONS])].reduce((n, s) => n + s.length + 2, 0);
  const kept = new Set<string>();
  for (const name of SUBAGENT_FIT_ORDER) {
    const s = sections.get(name);
    if (!s || s.length + 2 > room) continue;
    kept.add(name);
    room -= s.length + 2;
  }
  const left = SUBAGENT_SECTIONS.filter((n) => sections.has(n) && !kept.has(n));
  const out = [card, head, ...SUBAGENT_SECTIONS.filter((n) => kept.has(n)).map((n) => sections.get(n)!), note(left)].filter(Boolean).join("\n\n");
  if (missing.length) throw new DigestHeadingMissing(missing, out);
  return `${out}\n\n${contract}`;
}

/** Where the heading list for the fast voices' identity lives (USER data: the headings name the principal's own sections). */
export const FAST_VOICE_IDENTITY_FILE = "LIFEOS/USER/CONFIG/fast-voice-identity.json";

/** Who an identity section may reach: an addressed body only the principal opens, or a public one that hears other people too. */
export type IdentityAudience = "addressed" | "public";
export interface IdentitySection { title: string; heading: string; text: string }

/** Thrown when the identity file lacks a heading the fast-voice list names, so a runtime keeps its last good copy rather than speaking with a hole in it. */
export class IdentityHeadingMissing extends Error {
  constructor(readonly missing: string[]) {
    super(`StartupContext: the identity file lacks ${missing.map((h) => `"${h}"`).join(", ")}, which ${FAST_VOICE_IDENTITY_FILE} names; restore the heading or update the list`);
    this.name = "IdentityHeadingMissing";
  }
}

/**
 * The body under one heading, up to the next heading of any level, cut to `max` characters at a paragraph end, or at a
 * sentence end when one paragraph is longer than `max`; never mid-sentence. Null when the heading is not in the text.
 */
export function cutSection(md: string, heading: string, max: number): string | null {
  const lines = md.split("\n");
  const at = lines.findIndex((l) => l.trim() === heading.trim());
  if (at < 0) return null;
  const end = lines.findIndex((l, i) => i > at && /^#{1,6} /.test(l));
  const body = lines.slice(at + 1, end < 0 ? undefined : end).join("\n").trim();
  if (body.length <= max) return body;
  const kept: string[] = [];
  let n = 0;
  for (const p of body.split(/\n\s*\n/)) {
    if (n + p.length + (kept.length ? 2 : 0) > max) break;
    kept.push(p); n += p.length + (kept.length > 1 ? 2 : 0);
  }
  if (kept.length) return kept.join("\n\n");
  const first = body.slice(0, max);
  const stop = Math.max(first.lastIndexOf(". "), first.lastIndexOf(".\n"));
  return stop > 0 ? first.slice(0, stop + 1) : "";
}

/**
 * {{DA_NAME}}'s identity sections for a fast voice, cut by one export for every body (One {{DA_NAME}} ISC-28): the desk, the phone
 * app, the call, and the public-safe part for a guest body. The heading list is USER config; with no list (a blank
 * install) there is nothing to export and the result is empty. A listed heading missing from the file throws.
 */
export function fastVoiceIdentity(audience: IdentityAudience, root = ROOT): IdentitySection[] {
  const cfgPath = join(root, FAST_VOICE_IDENTITY_FILE);
  if (!existsSync(cfgPath)) return [];
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as { source: string; sections: { title: string; heading: string; audience: IdentityAudience; max?: number }[] };
  const srcPath = join(root, "LIFEOS/USER", cfg.source);
  if (!existsSync(srcPath)) return [];
  const md = readFileSync(srcPath, "utf8");
  const wanted = cfg.sections.filter((s) => audience === "addressed" || s.audience === "public");
  const out: IdentitySection[] = [];
  const missing: string[] = [];
  for (const s of wanted) {
    const text = cutSection(md, s.heading, s.max ?? 6000);
    if (text === null) missing.push(s.heading);
    else out.push({ title: s.title, heading: s.heading, text });
  }
  if (missing.length) throw new IdentityHeadingMissing(missing);
  return out;
}

/** The sections as one markdown block, each under its title, for a prompt file. */
export function fastVoiceIdentityText(audience: IdentityAudience, root = ROOT): string {
  return fastVoiceIdentity(audience, root).map((s) => `## ${s.title}\n\n${s.text}`).join("\n\n");
}

if (import.meta.main) {
  const cmd = process.argv[2];
  if (cmd === "write") console.log(writeStartupPrompt());
  else if (cmd === "digest") console.log(subagentDigest());
  else if (cmd === "identity") console.log(fastVoiceIdentityText(process.argv[3] === "public" ? "public" : "addressed"));
  else if (cmd === "sizes") {
    const check = turnOneCheck();
    console.log(JSON.stringify({ startup: startupPrompt().length, tex: startupPrompt({ constitution: false }).length, digest: subagentDigest().length, turn_one: check.chars, ceiling: "ceiling" in check ? check.ceiling : null, ceiling_status: check.status }));
  } else if (cmd === "ceiling") {
    // The gate leg for /ic and scripts: exit 1 when turn one is over the ceiling or the value is unusable.
    const check = turnOneCheck();
    console.log(JSON.stringify(check));
    process.exit(check.status === "over" || check.status === "invalid" ? 1 : 0);
  } else { console.error("usage: StartupContext.ts write|digest|sizes|ceiling|identity [addressed|public]"); process.exit(2); }
}
