#!/usr/bin/env bun
/**
 * @version 1.1.0.0
 * SubagentRules.hook.ts — SubagentStart: hands every subagent the Preferences' repo, environment and code rules.
 *
 * Subagents get their agent file and CLAUDE.md, never the parent's system prompt (Claude Code docs, sub-agents).
 * CLAUDE.md is gone since 2026-11-06, so this hook is how a builder agent still learns how to commit and what never
 * to touch. The digest comes from StartupContext.subagentDigest(), under Claude Code's 10,000-character cap for
 * SubagentStart context. A failure to build it never blocks the start (exit 0, the settings deny rules still bind the
 * subagent), but it is no longer silent (2026-11-09): the failure is written to stderr, shown to the principal as a
 * systemMessage, and handed to the subagent as a WARNING line ahead of whatever sections were found, so a renamed
 * Preferences heading cannot quietly leave builders without their rules.
 */
import { DigestHeadingMissing, subagentDigest } from "../LIFEOS/TOOLS/StartupContext";

/** What the hook prints for a digest failure: the warning, then any sections that were found. */
export function failureOutput(e: unknown): { systemMessage: string; hookSpecificOutput: { hookEventName: "SubagentStart"; additionalContext: string } } {
  const message = String((e as Error)?.message ?? e);
  const found = e instanceof DigestHeadingMissing ? e.digest : "";
  return {
    systemMessage: `SubagentRules: ${message}`,
    hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: `WARNING: the LifeOS subagent rules digest is incomplete. ${message}.${found ? `\n\n${found}` : ""}` },
  };
}

if (import.meta.main) {
  try {
    await Bun.stdin.text();
    const additionalContext = subagentDigest();
    if (additionalContext) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext } }));
  } catch (e) {
    process.stderr.write(`SubagentRules: ${String((e as Error)?.message ?? e)}\n`);
    process.stdout.write(JSON.stringify(failureOutput(e)));
  }
  process.exit(0);
}
