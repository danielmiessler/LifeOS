/**
 * SecurityText.ts — the constitution's security sections, for agent doors that cannot load the whole file.
 *
 * The terminal starts with the full system prompt (`--append-system-prompt-file`). A Relay text session and a
 * scheduled agent job each have their own output contract (a text message, a phone card or [SILENT]), so the
 * terminal's output format would break them. They start instead with the sections that say what is dangerous:
 * Permission Boundaries, Security Protocol and Security Boundaries, read live from the one file so there is no
 * second copy to drift (injection-defense-one-system ISA ISC-5).
 *
 * Fails closed: a missing file or a missing section throws, so a door never starts without the rules.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getClaudeDir } from "./Paths";
import { invariant } from "./Invariant.ts";

export const SECURITY_SECTIONS = ["Permission Boundaries", "Security Protocol", "Security Boundaries"] as const;

export function systemPromptPath(claudeDir = getClaudeDir()): string {
  return join(claudeDir, "LIFEOS", "CONSTITUTION.md");
}

/** One `## ` section of a markdown file, heading included, up to the next `## ` heading. */
export function section(markdown: string, heading: string): string | null {
  const lines = markdown.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`## ${heading}`));
  if (start < 0) return null;
  let end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  if (end < 0) end = lines.length;
  return lines.slice(start, end).join("\n").trim();
}

/** The security sections of the given system prompt text, in file order. Throws when any is missing. */
export function securitySectionsOf(markdown: string): string {
  const parts = SECURITY_SECTIONS.map((h) => {
    const s = section(markdown, h);
    invariant(s !== null && s.length > h.length + 10, `system prompt is missing its "${h}" section`);
    return s;
  });
  return parts.join("\n\n");
}

/** The block a door appends to its own system prompt. */
export function securityProtocolBlock(file = systemPromptPath()): string {
  const text = readFileSync(file, "utf8");
  return `# LifeOS security rules (from the system prompt, the same on every door)\n\n${securitySectionsOf(text)}`;
}
