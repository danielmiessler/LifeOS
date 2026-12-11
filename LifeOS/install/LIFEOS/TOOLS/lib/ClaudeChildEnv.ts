/**
 * @version 1.0.0.0
 * ClaudeChildEnv: the one rule for the environment of a headless `claude` child (public issue #2525, @drpaulobernardy).
 *
 * - ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN outrank the OAuth token in Anthropic's credential precedence, so
 *   either one in the environment moves subscription work onto API billing. Removed.
 * - ANTHROPIC_BASE_URL: a local proxy plus stripped keys gives 401 retries until timeout (#1440). Removed.
 * - CLAUDECODE: the nested-session guard. Removed.
 * - LIFEOS_NOTIFICATION_CHANNEL: a headless child never uses the desktop voice channel (#1975). Unset and `desktop`
 *   become `headless`; any other explicit channel (imessage, ...) passes through. `channel: "headless"` forces it.
 * - USER (opt-in, `fillUser`): the CLI finds its subscription login in the macOS Keychain by USER, and a launchd job
 *   may hand the child only PATH and HOME. os.userInfo() reports "unknown" under bun, so ask `id -un`. Where there is
 *   no `id` (Windows under PowerShell) the lookup comes back empty and USERNAME stands in (public issue #2774, @AmanzioJW).
 * - CLAUDE_CONFIG_DIR: the CLI reads only this to find its config root, so an install placed by LIFEOS_SKILLS_DIR alone
 *   would start the child on ~/.claude and create it there. When the base names no config root (CLAUDE_CONFIG_DIR, or
 *   the plugin marker CLAUDE_PLUGIN_ROOT, which must not become one) and the root LifeOS resolves is not the default,
 *   it is pinned. A default install gets nothing new (public issue #2812, @ronaldomt).
 *
 * - CLAUDE_CODE_DISABLE_FILE_MENTIONS: set to 1 by default. A headless child reads prompts that carry outside text
 *   (issues, feeds, harvested pages), and the CLI expands an `@path` in that text into the file's contents, so a
 *   stranger could attach ~/.claude/.env to a job whose output they later see. Measured 2026-11-18 on CLI 2.1.327:
 *   a canary file came back 2 of 2 without the switch and 0 of 2 with it (public advisory GHSA-3vv7-x96m-jjhp,
 *   @Raazgar). `fileMentions: "on"` is only for a caller whose whole prompt is its own text and whose `@` names a
 *   file it just made.
 *
 * Pure: it returns a copy and never touches the base, so a caller cannot scrub its own process by accident.
 */
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { claudeDirFor, defaultClaudeDir } from "../Paths";

export const SCRUBBED_VARS = ["CLAUDECODE", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"] as const;

export interface ClaudeChildEnvOptions {
  /** "keep" (default): unset or desktop becomes headless, other channels pass. "headless": always headless. */
  channel?: "keep" | "headless";
  /** Fill in USER from `id -un` when it is unset. */
  fillUser?: boolean;
  /** "off" (default): `@path` mentions in the prompt stay text. "on": the CLI may expand them. */
  fileMentions?: "off" | "on";
}

export function claudeChildEnv(
  base: NodeJS.ProcessEnv = process.env,
  opts: ClaudeChildEnvOptions = {},
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base };
  for (const k of SCRUBBED_VARS) delete env[k];
  const ch = env.LIFEOS_NOTIFICATION_CHANNEL;
  env.LIFEOS_NOTIFICATION_CHANNEL = opts.channel === "headless" || !ch || ch === "desktop" ? "headless" : ch;
  if (opts.fileMentions === "on") delete env.CLAUDE_CODE_DISABLE_FILE_MENTIONS;
  else env.CLAUDE_CODE_DISABLE_FILE_MENTIONS = "1";
  // A missing `id` leaves stdout null, so the lookup is optional and USERNAME is the fallback (public issue #2774, @AmanzioJW).
  if (opts.fillUser && !env.USER) env.USER = spawnSync("id", ["-un"], { encoding: "utf8" }).stdout?.trim() || env.USERNAME || undefined;
  // The root LifeOS resolved, pinned for the CLI when nothing in the base names one (public issue #2812, @ronaldomt).
  if (!env.CLAUDE_CONFIG_DIR && !env.CLAUDE_PLUGIN_ROOT) {
    const home = homedir();
    const root = claudeDirFor(env, home);
    if (root !== defaultClaudeDir(home)) env.CLAUDE_CONFIG_DIR = root;
  }
  return env;
}
