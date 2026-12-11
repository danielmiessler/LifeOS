/**
 * Allow entries earlier releases pre-approved and the current release does not: they run arbitrary code, so the
 * adopter decides about them (the Core consent text in Intents/Setup.md names them). Shared by InstallSettings
 * (which reports them), the release export (which strips them from the shipped settings), the release contract
 * (which fails a payload that still carries one) and the installer-f7 tests; kept apart because InstallSettings
 * runs on import.
 *
 * Three groups:
 * - Heads that run whatever they are handed: `bunx`, `bun run`, `bun test`, `git rm`.
 * - Heads that look read-only by their first word but write, move or delete files or run other programs:
 *   `find -delete` and `-exec`, `awk` `system()`, `sed -i`, `tee`, `cp`, `mv`, `ln`, `chmod`, and `bun test` on a
 *   test file written to an allowed temp path (GHSA-mvr8-hph6-wxhm, @mj-deving). `rg --pre <program>` runs a program on
 *   every file it searches, while `sort -o` and `yq -i` write files.
 * - `bun` on any script, or on every script under a directory (`bun hooks/:*`, `bun ~/.claude/:*`). The agent may
 *   write files under those directories, so a prompt injection could have it write a script and then run it with no
 *   prompt. A relative script path counts even when it names one file, because the working directory decides which
 *   file runs and `cd` is approved. A rule naming one fixed absolute file counts too (`bun ~/.claude/LIFEOS/TOOLS/X.ts:*`):
 *   the agent may edit that file or its imports and then run the edited code without a prompt.
 * - `interceptor eval`: it runs any script inside the signed-in browser, so an injected page or message could
 *   have the agent read whatever that browser session can see (RC 9.3.403.0 review).
 */

/** A class of permission rules, tested one rule string at a time. */
export interface RuleClass {
  test(rule: string): boolean;
}

const EXEC_HEADS = ["bunx", "bun run", "bun test", "git rm", "awk", "sed", "find", "tee", "cp", "mv", "ln", "chmod", "rg", "sort", "yq", "interceptor eval", "fd"];
const RUNS_OR_WRITES_HEAD = new RegExp(`^Bash\\((?:${EXEC_HEADS.join("|")})(?::|\\s|\\))`);

/** Exact blanket rules retired by the installer. Narrower user-authored rules are preserved on upgrades. */
export const LEGACY_EXEC_ALLOW: readonly string[] = [
  ...EXEC_HEADS.flatMap((head) => [`Bash(${head}:*)`, `Bash(${head} *)`]),
  "Bash(bun:*)", "Bash(bun *)", "Bash(bun ~/.claude/:*)", "Bash(bun hooks/:*)",
  "Bash(bun skills/:*)", "Bash(bun LIFEOS/:*)",
];

const ARBITRARY_SHELL = /^(?:Bash|Bash\(\s*\*.*\))$/;
const RUNS_INTERPRETER = /^Bash\((?:bun -e|bun x|npx|npm (?:run|exec)|pnpm (?:run|dlx|exec)|yarn (?:run|dlx)|node|deno|python[23]?|ruby|perl|php|sh|bash|zsh|eval|exec|xargs|sudo)(?::|\s|\))/;

/** A script file name `bun` runs directly. */
const SCRIPT_FILE = /\.(?:[cm]?[jt]sx?|sh)$/;

/** True when a `Bash(bun …)` rule lets the agent run a script it may have written itself. */
function runsWritableScript(rule: string): boolean {
  const m = /^Bash\(bun(?=[\s:)])\s*([^\s:)]*)/.exec(rule);
  if (m === null) return false;
  const arg = m[1];
  // `Bash(bun)` approves the bare command alone; `Bash(bun:*)` and `Bash(bun *)` approve bun with anything after it.
  if (arg === "") return rule !== "Bash(bun)";
  if (arg === "*") return true;
  if (arg.startsWith("-")) return false;
  const isPath = arg.includes("/") || arg.includes("*") || SCRIPT_FILE.test(arg);
  // A bare word is a bun subcommand (`bun pm ls`); the subcommands that run code are in RUNS_OR_WRITES_HEAD.
  return isPath;
}

export const EXEC_ALLOW_ENTRY: RuleClass = {
  test: (rule: string): boolean => ARBITRARY_SHELL.test(rule) || RUNS_OR_WRITES_HEAD.test(rule) || RUNS_INTERPRETER.test(rule) || runsWritableScript(rule),
};
