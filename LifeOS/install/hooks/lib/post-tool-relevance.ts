/**
 * @version 1.0.0.1
 * post-tool-relevance.ts — which PostToolObserver member handles a tool call, decided before the member is imported.
 *
 * Evaluate each member's lightweight relevance check before importing it (FUNCTIONHOOKS ISA F16, ISC-238).
 *
 * Contract: a test answers false only when the member, given that call, would return without reading, writing or
 * emitting anything. Each one is the member's own first gate or a superset of it; the member keeps its own gate
 * and still decides the rest. PostToolObserver.members.test.ts holds each test against its member.
 */
import { sep } from "node:path";

/** The tool call fields the tests read. */
export interface ToolCall {
  tool_name?: unknown;
  tool_input?: unknown;
}

export type Relevance = (input: ToolCall) => boolean;

function field(input: ToolCall, key: "file_path" | "command"): string {
  const v = (input.tool_input as Record<string, unknown> | null | undefined)?.[key];
  return typeof v === "string" ? v : "";
}

/** The ISA file names, as hooks/lib/isa-utils.ts ARTIFACT_FILENAME and LEGACY_ARTIFACT_FILENAME spell them
 *  (that module is not light, so the names are repeated here and the test holds them equal). */
export const ISA_FILE_NAMES = ["ISA.md", "PRD.md"] as const;

/** ISASync and CheckpointPerISC: the path ends in an ISA file name. ISASync's own gate is this `endsWith`;
 *  CheckpointPerISC's is basename equality, which every path passing it also passes here. */
export const touchesIsaFile: Relevance = (input) => {
  const p = field(input, "file_path");
  return ISA_FILE_NAMES.some((name) => p.endsWith(name));
};

/** KnowledgeWriteGuard: a Markdown file somewhere under a MEMORY/KNOWLEDGE directory. Its own gate is stricter
 *  (directly inside a typed dir of THIS install's KNOWLEDGE root, not `_`-prefixed); any path passing that passes this. */
export const touchesKnowledgeNote: Relevance = (input) => {
  const p = field(input, "file_path");
  return p.endsWith(".md") && p.includes(`${sep}MEMORY${sep}KNOWLEDGE${sep}`);
};

/** A Bash command that deploys or deletes Cloudflare infrastructure through Wrangler, cf, Airlock.ts, or a deploy script. */
export const CLOUDFLARE_MUTATION_RE =
  /wrangler(@\S+)?\s+(deploy|delete|pages\s+deploy)|deploy\.sh|(?:CfEnv|Airlock)\.ts\s+deploy|(?:(?<![\w.-])cf(?:@\S+)?|\b(?:CfEnv|Airlock)\.ts)\s+(?:[\w-]+\s+){0,3}(?:deploy|delete|bulk-delete)\b(?!-)/;

/** The Atlas sources a tool call hints (AtlasEventCapture appends one events row per source). This is the
 *  member's whole matcher, not a copy: AtlasEventCapture.hook.ts calls it, so the two can never disagree. */
export function atlasSources(input: ToolCall): Set<string> {
  const tool = typeof input.tool_name === "string" ? input.tool_name : "";
  const cmd = field(input, "command");
  const filePath = field(input, "file_path");
  const sources = new Set<string>();
  if (tool === "Bash") {
    if (CLOUDFLARE_MUTATION_RE.test(cmd)) sources.add("cloudflare");
    if (/\bdns_records\b|zones\/.*\/dns/.test(cmd)) sources.add("cloudflare");
    if (/\bgh\s+repo\s+(create|delete|rename|archive)/.test(cmd)) sources.add("github");
    if (/launchctl\s+(load|unload|bootstrap|bootout)/.test(cmd)) sources.add("launchd");
    // Linux sibling of the launchctl match above, for the systemd collector.
    // ported from public PR #1743, @schmetti-dev
    if (/systemctl\s+--user\s+(enable|disable|start|stop|daemon-reload)/.test(cmd)) sources.add("systemd");
  } else if (tool === "Write" || tool === "Edit" || tool === "MultiEdit") {
    if (/\/PROJECTS\.md$/.test(filePath)) sources.add("projects");
    if (/\/GEAR\.md$/.test(filePath)) sources.add("gear");
    if (/infra-inventory\.ts$/.test(filePath)) sources.add("infra-inventory");
    if (/Library\/LaunchAgents\/com\.(lifeos|pai)\./.test(filePath)) sources.add("launchd");
    // Linux sibling — a unit file edited directly under systemd's user dir.
    if (/\.config\/systemd\/user\/com\.(lifeos|pai)\./.test(filePath)) sources.add("systemd");
  }
  return sources;
}

/** AtlasEventCapture: the call hints at least one Atlas source. */
export const hintsAtlas: Relevance = (input) => atlasSources(input).size > 0;

/** Members for which the tool name is the whole gate: a delivery-record member whose Bash backstop scans the delivery
 *  roots after every Bash call and whose Write/Edit step consumes the hand-off record the call left, whatever the path,
 *  and a workflow-launch member whose work is reading the launch result itself. */
export const everyCall: Relevance = () => true;
