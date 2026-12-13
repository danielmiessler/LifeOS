/**
 * SkillOverrides: which skills Claude Code's `skillOverrides` setting turns off.
 *
 * A skill set to "off" is hidden from the model, so Pulse must not list its intents as runnable
 * workflows and marks it disabled on the Skills page (public issue #3190). Read only: this file
 * never writes settings.
 *
 * Sources, later wins per skill: settings.json, then settings.local.json, both under the config root.
 * A missing or unreadable file contributes nothing.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The skill names a parsed settings object turns off. Pure. */
export function offSkills(settings: unknown): Set<string> {
  const off = new Set<string>();
  if (settings === null || typeof settings !== "object" || Array.isArray(settings)) return off;
  const overrides = (settings as Record<string, unknown>).skillOverrides;
  if (overrides === null || typeof overrides !== "object" || Array.isArray(overrides)) return off;
  for (const [name, value] of Object.entries(overrides)) if (value === "off") off.add(name);
  return off;
}

function readSettings(path: string): Record<string, unknown> | null {
  try {
    if (!existsSync(path)) return null;
    const value = JSON.parse(readFileSync(path, "utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** Skills turned off for the install rooted at `claudeDir`. A later file's "on" (or any non-"off" value) re-enables. */
export function disabledSkills(claudeDir: string): Set<string> {
  const off = new Set<string>();
  for (const file of ["settings.json", "settings.local.json"]) {
    const overrides = readSettings(join(claudeDir, file))?.skillOverrides;
    if (overrides === null || typeof overrides !== "object" || Array.isArray(overrides)) continue;
    for (const [name, value] of Object.entries(overrides as Record<string, unknown>)) {
      if (value === "off") off.add(name);
      else off.delete(name);
    }
  }
  return off;
}
