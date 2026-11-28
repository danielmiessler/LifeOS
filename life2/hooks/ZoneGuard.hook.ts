#!/usr/bin/env bun
// ZoneGuard: PreToolUse hook that blocks Zone 3 (records) and Zone 4 (secret) access.
// Installed as <configRoot>/hooks/life2/ZoneGuard.hook.ts with lib/zones.ts and lib/profile.ts beside it.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PATH_TOOLS, decide, parseRules, type ZoneRules } from "./lib/zones.ts";

function deny(reason: string): never {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    }),
  );
  process.exit(0);
}

function rulesPath(): string {
  const env = process.env.LIFE2_ZONES;
  if (env) return env;
  const cfg = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  return join(cfg, "LIFEOS", "USER", "CUSTOMIZATIONS", "LIFE2", "zones.json");
}

try {
  let input: { tool_name: string; tool_input: Record<string, unknown>; cwd: string };
  try {
    const raw = JSON.parse(readFileSync(0, "utf8"));
    if (typeof raw !== "object" || raw === null || Array.isArray(raw) || typeof raw.tool_name !== "string")
      throw new Error("not a hook payload");
    input = {
      tool_name: raw.tool_name,
      tool_input: typeof raw.tool_input === "object" && raw.tool_input !== null ? raw.tool_input : {},
      cwd: typeof raw.cwd === "string" && raw.cwd !== "" ? raw.cwd : process.cwd(),
    };
  } catch {
    deny("ZoneGuard: unreadable hook input; blocked to be safe.");
  }

  let rules: ZoneRules | null = null;
  let why = "";
  try {
    rules = parseRules(JSON.parse(readFileSync(rulesPath(), "utf8")));
  } catch (e) {
    why = e instanceof Error ? e.message : String(e);
  }

  if (!rules) {
    if (PATH_TOOLS.includes(input.tool_name))
      deny(`ZoneGuard rules missing or unreadable (${why}). Path tools are blocked until you run \`life2 apply\` to regenerate zones.json.`);
    process.exit(0);
  }

  const d = decide(input, rules);
  if (d.decision === "deny") deny(d.reason ?? "ZoneGuard: blocked");
  process.exit(0);
} catch (e) {
  deny(`ZoneGuard: internal error (${e instanceof Error ? e.message : String(e)}); blocked to be safe.`);
}
