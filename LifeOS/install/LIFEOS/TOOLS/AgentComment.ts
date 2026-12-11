#!/usr/bin/env bun
/**
 * AgentComment labels agent-written GitHub comments because they are posted through the operator's account.
 *
 * The header is a GitHub note callout naming the DA and the principal, read from identity, never hardcoded:
 *
 *   > [!NOTE]
 *   > 🤖 **<DA> (AI assistant) responding on behalf of <principal>**
 *
 * USAGE:
 *   bun AgentComment.ts header          print the header
 *   bun AgentComment.ts wrap < body     print the body with the header in front (idempotent)
 *
 * Tools that post comments call `attribute()`; the LifeOSHooks plugin refuses a `gh` comment typed in Bash whose
 * body carries no AGENT_MARK.
 */
import { getDAName, getPrincipalName } from "../../hooks/lib/identity";

/** The glyph the plugin's check looks for; present in every header. */
export const AGENT_MARK = "🤖";

export function attributionHeader(da = getDAName(), principal = getPrincipalName()): string {
  return `> [!NOTE]\n> ${AGENT_MARK} **${da} (AI assistant) responding on behalf of ${principal}**`;
}

/**
 * True when the body already opens with an attribution header: line one is exactly the note marker and line two opens
 * with the mark. Readers that ask "did an agent write this?" use the same test, so text this function passes through
 * unmarked can never be read as a person's. A looser test let a long first line carry the mark far from the top.
 */
export function isAttributed(body: string): boolean {
  const [first, second] = body.replace(/^\s+/, "").split("\n");
  return first?.trim() === "> [!NOTE]" && typeof second === "string" && second.replace(/^>\s*/, "").startsWith(AGENT_MARK);
}

/** The body with the header in front, unless it already opens with one. Pure apart from the identity read. */
export function attribute(body: string, header = attributionHeader()): string {
  if (isAttributed(body)) return body;
  return `${header}\n\n${body.replace(/^\s+/, "")}`;
}

if (import.meta.main) {
  const cmd = process.argv[2];
  if (cmd === "header") console.log(attributionHeader());
  else if (cmd === "wrap") process.stdout.write(attribute(await Bun.stdin.text()));
  else { console.error("usage: bun AgentComment.ts header | wrap < body"); process.exit(2); }
}
