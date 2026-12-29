/**
 * @version 1.0.0.0
 * PlistRootEnv: the install-root variables a rendered TOOLS launchd plist carries (public issue #2812, @ronaldomt).
 *
 * launchd starts a job with only the plist's EnvironmentVariables, so a job of an install placed with
 * CLAUDE_CONFIG_DIR (or LIFEOS_DIR) lost them, resolved the default root in code, and wrote into ~/.claude, and the
 * headless `claude` it spawned opened ~/.claude too. The values the installing process was given are added to the
 * template's EnvironmentVariables dict, by the same rule the Workflows dispatcher and Conduit plists use
 * (WORKFLOWS/engine/schedule-install.ts installRootEnv): a value that resolves to the default root is left out, so a
 * default install's plist is byte-identical to the one rendered before.
 */
import { homedir } from "node:os";
import { installRootEnv } from "../../WORKFLOWS/engine/schedule-install";

const ENV_DICT = /(<key>EnvironmentVariables<\/key>\s*<dict>)/;

export const escapeXml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function withRootEnv(plist: string, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const entries = Object.entries(installRootEnv(env, home));
  if (entries.length === 0) return plist;
  if (!ENV_DICT.test(plist)) throw new Error("PlistRootEnv: the plist has no EnvironmentVariables dict to carry the install root");
  const xml = entries.map(([k, v]) => `\n    <key>${k}</key>\n    <string>${escapeXml(v)}</string>`).join("");
  return plist.replace(ENV_DICT, (m) => `${m}${xml}`);
}
