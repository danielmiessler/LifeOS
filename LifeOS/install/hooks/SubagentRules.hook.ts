#!/usr/bin/env bun
/**
 * @version 1.3.0.0
 * SubagentRules.hook.ts — SubagentStart: hands every subagent the Preferences' repo, environment and code rules.
 *
 * Subagents get their agent file and CLAUDE.md, never the parent's system prompt (Claude Code docs, sub-agents).
 * CLAUDE.md is gone since 2026-11-06, so this hook is how a builder agent still learns how to commit and what never
 * to touch. The digest comes from StartupContext.subagentDigest(), under Claude Code's 10,000-character cap for
 * SubagentStart context. A failure to build it never blocks the start (exit 0, the settings deny rules still bind the
 * subagent), but it is no longer silent (2026-11-09): the failure is written to stderr, shown to the principal as a
 * systemMessage, and handed to the subagent as a WARNING line ahead of whatever sections were found, so a renamed
 * Preferences heading cannot quietly leave builders without their rules.
 *
 * While this Mac is busy or over its limit the digest is followed by the machine-load block (Vigil ISA F32, ISC-1431),
 * so the agents doing the local work know where it can go and that nothing is cut to fit. It is left off when the two
 * together would pass the cap, and it fails open.
 *
 * An agent whose file sets `maxTurns` is told its turn budget (public issue #3281): Claude Code stops the agent at the
 * cap without telling it, so an agent that does not know the number cannot plan to it or say it was cut off.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DigestHeadingMissing, subagentDigest } from "../LIFEOS/TOOLS/StartupContext";

/** Claude Code's cap on SubagentStart context, in characters. */
const SUBAGENT_CONTEXT_CAP = 10_000;

/** The turn-budget line for an agent whose file in `<root>/agents/` sets `maxTurns`, or null when it sets none. */
export function turnBudgetLine(agentType: unknown, root: string): string | null {
  if (typeof agentType !== "string") return null;
  const name = agentType.slice(agentType.lastIndexOf(":") + 1);
  if (!/^[A-Za-z0-9_-]+$/.test(name)) return null;
  const path = join(root, "agents", `${name}.md`);
  if (!existsSync(path)) return null;
  const front = /^---\n([\s\S]*?)\n---/.exec(readFileSync(path, "utf8"))?.[1] ?? "";
  const turns = /^maxTurns:\s*(\d+)\s*$/m.exec(front)?.[1];
  if (!turns) return null;
  return `Turn budget: you have ${turns} turns, and Claude Code stops you at the last one without warning. Plan the work to fit, and if you reach the cap with work left, end your report with "stopped at turn cap" and what is still undone.`;
}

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
    let agentType: unknown;
    try { agentType = JSON.parse(await Bun.stdin.text())?.agent_type; } catch { /* no agent type: no budget line */ }
    let budget: string | null = null;
    try { budget = turnBudgetLine(agentType, join(import.meta.dir, "..")); } catch { /* unreadable agent file: no budget line */ }
    const digest = budget ? `${subagentDigest()}\n\n${budget}` : subagentDigest();
    let load: string | null = null;
    try { load = (await import("../LIFEOS/TOOLS/MachineLoad")).machineLoadContext("subagent"); } catch { /* no block */ }
    const additionalContext = load && digest.length + load.length + 2 < SUBAGENT_CONTEXT_CAP ? `${digest}\n\n${load}` : digest;
    if (additionalContext) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext } }));
  } catch (e) {
    process.stderr.write(`SubagentRules: ${String((e as Error)?.message ?? e)}\n`);
    process.stdout.write(JSON.stringify(failureOutput(e)));
  }
  process.exit(0);
}
