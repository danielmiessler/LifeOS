#!/usr/bin/env bun
/**
 * @version 1.0.0.0
 * MindsRecord.hook.ts — a PostToolObserver member (Router ISA F46, R433): notes on the session's minds file that this turn
 * ran a thinking skill (a Skill call) or Fable (an Agent call of Fable or FableThink), for the statusline's chips.
 *
 * It only records. It returns nothing and prints nothing, so the session never sees it (R437), and the record
 * functions never throw, so a tool call is never held up by it. The run itself is the evidence: the model saying it ran
 * something records nothing.
 */
import { recordMind, recordSkill, THINKING_SKILLS } from "../LIFEOS/ROUTER/Minds";

const FABLE_AGENTS = new Set(["Fable", "FableThink"]);

export function run(input: { session_id?: unknown; tool_name?: unknown; tool_input?: unknown }): void {
  const session = input.session_id;
  const args = input.tool_input;
  if (typeof session !== "string" || !args || typeof args !== "object") return;
  if (input.tool_name === "Skill") {
    const skill = (args as { skill?: unknown }).skill;
    // A plugin skill arrives as "plugin:Name"; the name after the last colon is the one on the list.
    const name = typeof skill === "string" ? skill.split(":").pop() ?? "" : "";
    if ((THINKING_SKILLS as readonly string[]).includes(name)) recordSkill(session, name);
  } else if (input.tool_name === "Agent") {
    const kind = (args as { subagent_type?: unknown }).subagent_type;
    if (typeof kind === "string" && FABLE_AGENTS.has(kind)) recordMind(session, "Fable", "ok");
  }
}

if (import.meta.main) {
  const { readStdinJson } = await import("./lib/hook-stdin");
  const input = await readStdinJson();
  if (input) run(input);
  process.exit(0);
}
