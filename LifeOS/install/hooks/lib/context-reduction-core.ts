/**
 * @version 1.0.0.9
 * context-reduction-core.ts — the RTK auto-rewrite rules as a pure function.
 *
 * A TypeScript port of ContextReduction.hook.sh (git/gh status-path rewrites plus
 * the interceptor-screenshot cwd redirect), byte-for-behavior, so the LifeOSHooks
 * plugin can run the rewrite as a typed `tool.call` hook and the 40-probe suite
 * can run against a function instead of a spawned shell. The shell hook stays
 * the command-hook path; both must agree — ContextReduction.test.ts pins the
 * shell, skills/LifeOSHooks/tests/context-reduction.test.ts pins this (source tree only; tests do not ship).
 *
 * INVARIANT (2026-06-10, do not regress): only rewrite when the rtk subcommand is a
 * transparent passthrough to the SAME binary AND parse failure falls back to identical
 * semantics. NEVER rewrite read-path commands whose stdout the model reasons over as
 * evidence — search (rg/grep), file reads (cat/head), listings (ls/tree/find), diffs,
 * HTTP (curl/wget), queries (psql/aws). Compress what the model WATCHES (VCS status,
 * gh metadata), distinct from what it reads.
 *
 * PURE: no imports, no I/O. Whether `rtk` is on PATH is the caller's question.
 */

// diff/show/log are READ paths (rtk caps hunks at 100 lines, drops patch headers
// and commit bodies): excluded per the INVARIANT (public issue #2209, @corobis).
// Mirrors ContextReduction.hook.sh since its 2026-07-13 shrink: status, and branch with listing flags only.
// Mutations (add, commit, push, pull, fetch, stash) run raw: rtk in front of a push reads as a wrapper the
// public-push gate cannot vouch for, and nothing about a mutation needs compressing (2026-10-21).
const GIT_STATUS_SUBCOMMANDS = /^status(\s|$)/;
const BRANCH_LISTING_FLAGS = new Set(["-a", "-r", "-v", "-vv", "-l", "--all", "--remotes", "--verbose", "--list", "--show-current", "--no-color", "--color"]);
const isBranchListing = (sub: string) => /^branch(\s|$)/.test(sub) && sub.split(/\s+/).slice(1).filter(Boolean).every((a) => BRANCH_LISTING_FLAGS.has(a));
/** Control, pipe, substitution and redirection characters: any one means not a simple command. */
const SHELL_CONTROL_RE = /[;&|`$<>()\\]/;
const ENV_PREFIX_RE = /^([A-Za-z_][A-Za-z0-9_]*=[^ ]* +)+/;

// A rewritten command runs exactly as written, so it is only rewritten when nothing in it can change what the
// binary executes (release review 9.4.451.0): git's `-c`/`--config-env`/`--exec-path`/`--git-dir` and env such as
// GIT_CONFIG_*, GIT_PAGER=<cmd> or PATH can each make `git status` run another program, so they are never stripped
// for the decision and then kept in the command. The decision reads the command as it runs: every global option and
// every env assignment must be on these inert lists, or the command is left alone.
/** Env assignments a rewrite may carry: name → the exact values allowed. */
const INERT_ENV: ReadonlyMap<string, RegExp> = new Map([
  ["GIT_PAGER", /^cat$/], ["PAGER", /^cat$/],
  ["NO_COLOR", /^[01]?$/], ["CLICOLOR", /^[01]$/], ["GIT_OPTIONAL_LOCKS", /^0$/],
  ["LANG", /^[A-Za-z0-9_.@-]+$/], ["LC_ALL", /^[A-Za-z0-9_.@-]+$/],
]);
/** git global options that take no value and cannot run anything. */
const INERT_GIT_FLAGS = new Set(["--no-pager", "--no-optional-locks", "--literal-pathspecs", "--no-replace-objects"]);

/** True when every `NAME=value ` in the prefix is on INERT_ENV. */
function envPrefixInert(prefix: string): boolean {
  for (const pair of prefix.trim().split(/ +/).filter(Boolean)) {
    const eq = pair.indexOf("=");
    const allowed = INERT_ENV.get(pair.slice(0, eq));
    if (!allowed || !allowed.test(pair.slice(eq + 1))) return false;
  }
  return true;
}

/** The git subcommand and its arguments after the global options, or null when a global option is not inert.
 *  `-C <dir>` is kept: it changes the directory only, as a `cd` before the command would. */
function gitSubcommand(body: string): string | null {
  const words = body.replace(/^git\s+/, "").split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < words.length && words[i]!.startsWith("-")) {
    const w = words[i]!;
    if (w === "-C") { if (i + 1 >= words.length) return null; i += 2; continue; }
    if (INERT_GIT_FLAGS.has(w)) { i += 1; continue; }
    return null; // -c, --config-env, --exec-path, --git-dir, --work-tree, -p and every other option
  }
  return words.slice(i).join(" ");
}

/** The rewritten command, or null when the command is left as it is. */
export function rewriteCommand(cmd: string): string | null {
  if (!cmd) return null;
  // Already rtk, heredocs, multi-line scripts: never touched (byte-offset rules
  // below assume single-line semantics).
  if (/^rtk /.test(cmd) || /\/rtk /.test(cmd)) return null;
  if (cmd.includes("<<")) return null;
  if (cmd.includes("\n")) return null;
  // Simple single commands only (2026-10-13 audit, finding 17): the shell hook
  // emits permissionDecision "allow" for the whole string, so a compound such as
  // `git status; <anything>` must never be rewritten (and thereby approved).
  if (SHELL_CONTROL_RE.test(cmd)) return null;

  const envMatch = cmd.match(ENV_PREFIX_RE);
  const envPrefix = envMatch ? envMatch[0] : "";
  if (!envPrefixInert(envPrefix)) return null;
  const body = cmd.slice(envPrefix.length);
  const match = body;

  // git (status-path only — see INVARIANT)
  if (/^git\s/.test(match)) {
    const sub = gitSubcommand(match);
    if (sub !== null && (GIT_STATUS_SUBCOMMANDS.test(sub) || isBranchListing(sub))) return `${envPrefix}rtk ${body}`;
    return null;
  }

  // gh: the metadata reads of pr/issue/run/release only. `gh api` and every other gh subcommand run raw: they can
  // mutate (`gh api -X DELETE`, `gh api gists`, `gh release create`, `gh pr merge`), and `rtk gh …` matches none of
  // the command-text permission rules written for `gh …`, which nothing re-checks (public issue #2861, @tbouquet).
  if (/^gh\s+(pr|issue|run|release)\s+(list|view|status|checks)(\s|$)/.test(match)) {
    return `${envPrefix}${body.replace(/^gh /, "rtk gh ")}`;
  }

  // interceptor screenshot --save — redirect output to the user's own cache dir (0700), never the
  // shared /tmp: these are screenshots of the principal's authenticated pages (round-21 audit).
  if (/^interceptor\s+screenshot(\s|$)/.test(match) && /--save/.test(match)) {
    return `${envPrefix}mkdir -p "\${XDG_CACHE_HOME:-$HOME/.cache}/lifeos-screenshots" && chmod 700 "\${XDG_CACHE_HOME:-$HOME/.cache}/lifeos-screenshots" && ( cd "\${XDG_CACHE_HOME:-$HOME/.cache}/lifeos-screenshots" && ${body} )`;
  }

  return null;
}
