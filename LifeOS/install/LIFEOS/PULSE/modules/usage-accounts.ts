/**
 * Private Pulse extension: per-account polling for the usage module, backed by the account pool
 * (LIFEOS/TOOLS/AccountPool.ts, AccountSwitch.ts; SubRouter on the desktop).
 *
 * usage.ts loads this file when it exists. An install with no account registry polls nothing and its
 * /accounts route reads an empty state. Contract: the AccountsExtension interface in usage.ts.
 *
 * AccountPool.ts polls usage for each Claude Code login in Keychain and writes accounts-usage.json.
 * The cache holds emails and usage figures without storing tokens.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loginCommand as poolLoginCommand, poll as poolPoll, readRegistry } from "../../TOOLS/AccountPool.ts";
import { isPlaceholderLogin } from "./usage.ts";

/** The private skill that owns account recommendations; LIFEOS_ACCOUNTPOOL_SKILL points elsewhere for tests. */
function accountPoolSkillPath(): string {
  return process.env.LIFEOS_ACCOUNTPOOL_SKILL || join(import.meta.dir, "..", "..", "..", "skills", "_ACCOUNTPOOL", "SKILL.md");
}

type Registry = ReturnType<typeof readRegistry>;

/** The registry, or null when the account pool is not configured on this install. */
function registryOrNull(): Registry | null {
  try { return readRegistry(); } catch { return null; }
}

/** No registry, or only the shipped template's placeholder row, means the pool is not configured here (Pulse ISA
 *  F67): usage.ts stays silent rather than logging a failure every 15 minutes, and never polls a stranger's live
 *  login under the template's address. */
export function configured(): boolean {
  const reg = registryOrNull();
  return reg !== null && reg.accounts.some((a) => !isPlaceholderLogin(String(a.email ?? "")));
}

export async function poll(): Promise<void> {
  await poolPoll();
}

/** A needs-login card carries the one command that logs that account in, the same string
 *  `AccountPool.ts login <slug>` prints.
 *  Null for a slug the registry does not know, or when there is no registry. */
export function loginCommand(slug: string): string | null {
  const reg = registryOrNull();
  return reg && reg.accounts.some((a) => a.slug === slug) ? poolLoginCommand(reg, slug) : null;
}

/** Pulse /usage shows the "switch to" recommendation only when skills/_ACCOUNTPOOL is installed. */
export function showsRecommendation(): boolean {
  return existsSync(accountPoolSkillPath());
}

/** After each timed poll: let AccountSwitch move the Claude and Codex logins if one has more headroom. */
export async function afterPoll(): Promise<void> {
  const { switchAuto } = await import("../../TOOLS/AccountSwitch.ts");
  await switchAuto();
  await switchAuto("codex");
}
