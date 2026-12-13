#!/usr/bin/env bun
/**
 * @version 2.0.0.1
 * Router.ts — the one door onto LifeOS model-and-agent routing.
 *
 * The Router is the system that answers "who runs this, on which model, at what
 * reasoning effort, and how do I ask for it by name." The data lives in ONE
 * registry, `LIFEOS/TOOLS/models.ts` (Claude tiers, cross-vendor lanes, spoken
 * levels); the roster is `agents/*.md`, each agent named for the model it runs.
 * This CLI reads both and never writes: it is the view, not a second registry.
 *
 *   bun LIFEOS/ROUTER/Router.ts lanes            every agent → vendor lane / tier, effort, sandbox
 *   bun LIFEOS/ROUTER/Router.ts resolve <phrase> a spoken level ("max intelligence") → agent → lane
 *   bun LIFEOS/ROUTER/Router.ts status           parity: exit 1 when an agent has no lane or an alias dangles
 *   bun LIFEOS/ROUTER/Router.ts models [--files] every model in use: vendor, id, upgrade path, consuming files (ModelMap.ts)
 *   bun LIFEOS/ROUTER/Router.ts --json ...       machine output
 *
 * Lane resolution mirrors hooks/AgentInvocation.hook.ts and HookBridge codex-lanes:
 * an explicit `lane:` frontmatter key wins, else the type with a lower-cased first
 * letter, looked up in CROSS_VENDOR; a Claude-side agent carries a tier alias in
 * `model:`. Doc: LIFEOS/DOCUMENTATION/Router/RouterSystem.md · ISA: LIFEOS/ROUTER/ISA.md (maintainer-side state of record, not in the release)
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CROSS_VENDOR, EFFORT_MODEL, INTELLIGENCE_AGENT, WORK_LADDER, agentForIntelligence } from "../TOOLS/models";
import { getClaudeDir, lifeosPath } from "../TOOLS/Paths";

export type AgentRoute = {
  agent: string;
  /** Frontmatter pin, including a codex agent's Claude wrapper. */
  modelPin: string | null;
  /** "codex" when the work runs in a `codex exec` child on a CROSS_VENDOR lane; "claude" when the agent itself is the worker
   *  (a tier alias in `model:`, or no `model:` at all — it inherits the session carrier, the documented default) */
  runtime: "codex" | "claude" | "unresolved";
  /** CROSS_VENDOR key, Claude tier alias, or "inherit" (session carrier) */
  lane: string | null;
  /** the id the lane resolves to today (never typed into prose; read here) */
  model: string | null;
  vendor: "openai" | "anthropic" | "google" | "xai" | "local" | "unknown";
  effort: string | null;
  sandbox: string | null;
  readOnly: boolean;
};

const CLAUDE_TIERS = new Set(["opus", "sonnet", "haiku", "fable"]);

function vendorOf(model: string | null): AgentRoute["vendor"] {
  if (!model) return "unknown";
  if (/^gpt-/.test(model)) return "openai";
  if (/^claude-/.test(model) || CLAUDE_TIERS.has(model)) return "anthropic";
  if (/^gemini/.test(model)) return "google";
  if (/^grok/.test(model)) return "xai";
  if (model === CROSS_VENDOR.local) return "local";
  return "unknown";
}

/** Resolve one agent file's route. Pure over the file text plus the registry. */
export function routeOf(type: string, text: string, registry: Record<string, string> = CROSS_VENDOR): AgentRoute {
  const fm = text.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
  const laneKey = fm.match(/^lane:\s*(\S+)/m)?.[1] ?? type.charAt(0).toLowerCase() + type.slice(1);
  // An explicit effort in an invocation: codex's --reasoning-effort or Worker.ts --effort, never a bracketed list of choices.
  const effort = text.split("\n").filter((l) => /^\s*bun\s/.test(l)).join("\n").match(/--(?:reasoning-)?effort\s+(low|medium|high|xhigh)\b(?!\s*\|)/)?.[1] ?? null;
  const sandbox = text.match(/--sandbox\s+([\w-]+)/)?.[1] ?? null;
  const toolsLine = fm.match(/^tools:\s*(.+)$/m)?.[1];
  // R317 (2026-11-20): with a `tools:` allowlist, an agent writes when it holds a file-editing tool, or holds Bash and
  // its body runs a writing harness (Worker.ts, a codex workspace-write sandbox, an allowAll approval). Bash alone is the
  // contract-bound invocation channel a side lane uses to call its tool, as it was under the old disallowedTools rule.
  // An invocation, never a prose mention: GeminiResearcher names Worker.ts only to say builds run elsewhere (Sol and Neon review, 2026-11-20).
  const writingHarness = /\bbun\s+\S*Worker\.ts\s+(?:<lane>|(?:sol|astra|neon|carbon)\b)|--sandbox\s+workspace-write|--approval\s+allowAll/i.test(text);
  const readOnly = toolsLine
    ? !/\b(Edit|Write|MultiEdit|NotebookEdit)\b/.test(toolsLine) && !(/\bBash\b/.test(toolsLine) && writingHarness)
    : /^\s*-\s*Edit\s*$/m.test(fm) && /^\s*-\s*Write\s*$/m.test(fm);
  const modelLine = fm.match(/^model:\s*["']?([^"'\n#]+?)["']?\s*(?:#.*)?$/m)?.[1]?.trim() ?? null;
  if (registry[laneKey]) {
    return { agent: type, modelPin: modelLine, runtime: "codex", lane: laneKey, model: registry[laneKey], vendor: vendorOf(registry[laneKey]), effort, sandbox, readOnly };
  }
  const fmEffort = fm.match(/^effort:\s*"?(\w+)"?/m)?.[1] ?? null;
  if (modelLine && CLAUDE_TIERS.has(modelLine)) {
    return { agent: type, modelPin: modelLine, runtime: "claude", lane: modelLine, model: modelLine, vendor: "anthropic", effort: fmEffort, sandbox: null, readOnly };
  }
  if (!modelLine || modelLine === "inherit") {
    // No pin: the dispatch inherits the session carrier (PREFERENCES § Model selection — naming a model is what rots).
    return { agent: type, modelPin: modelLine, runtime: "claude", lane: "inherit", model: "session carrier", vendor: "anthropic", effort: fmEffort, sandbox: null, readOnly };
  }
  // A model: that is neither a tier alias nor inherit is a pinned id or a typo — the drift the registry exists to prevent.
  return { agent: type, modelPin: modelLine, runtime: "unresolved", lane: null, model: null, vendor: "unknown", effort, sandbox, readOnly };
}

/**
 * The Anthropic tiers dispatched natively (Router R319, 2026-11-20): no agent file stands behind them. The main session
 * runs one as `Agent({ subagent_type: "general-purpose", model: <alias>, effort })`; the ladder and the spoken levels
 * still name them, and the rules their old files carried reach every subagent as the builder contract.
 */
export const NATIVE_CLAUDE: Readonly<Record<string, { lane: "opus" | "sonnet" | "haiku"; effort: "high" }>> = {
  Opus: { lane: "opus", effort: "high" },
  Sonnet: { lane: "sonnet", effort: "high" },
  Haiku: { lane: "haiku", effort: "high" },
};

/** The route of a native Anthropic tier, or null for any other name. */
export function nativeRoute(agent: string): AgentRoute | null {
  const n = NATIVE_CLAUDE[agent];
  return n ? { agent, modelPin: n.lane, runtime: "claude", lane: n.lane, model: n.lane, vendor: "anthropic", effort: n.effort, sandbox: null, readOnly: false } : null;
}

/** Every agent in the roster dir, routed, plus each native tier no file names. */
export function roster(agentsDir: string, registry: Record<string, string> = CROSS_VENDOR): AgentRoute[] {
  const files = existsSync(agentsDir)
    ? readdirSync(agentsDir).filter((f) => f.endsWith(".md") && f !== "README.md").map((f) => routeOf(f.slice(0, -3), readFileSync(join(agentsDir, f), "utf8"), registry))
    : [];
  const native = Object.keys(NATIVE_CLAUDE).filter((a) => !files.some((r) => r.agent === a)).map((a) => nativeRoute(a)!);
  return [...files, ...native].sort((a, b) => (a.agent < b.agent ? -1 : a.agent > b.agent ? 1 : 0));
}

export type Resolution = { phrase: string; agent: string | null; route: AgentRoute | null };

/** A spoken level → agent → its route. */
export function resolve(phrase: string, routes: AgentRoute[], aliases: Record<string, string> = INTELLIGENCE_AGENT): Resolution {
  const agent = agentForIntelligenceIn(phrase, aliases);
  return { phrase, agent, route: agent ? routes.find((r) => r.agent === agent) ?? null : null };
}

function agentForIntelligenceIn(phrase: string, aliases: Record<string, string>): string | null {
  if (aliases === INTELLIGENCE_AGENT) return agentForIntelligence(phrase);
  const key = phrase.trim().toLowerCase().replace(/[-_]+/g, " ").replace(/\s+/g, " ");
  return aliases[key] ?? null;
}

export type Status = { ok: boolean; unresolved: string[]; dangling: string[]; ladder: string[]; cheapTiers: string[]; badEffort: string[]; agents: number; lanes: number };

/**
 * Haiku serves the low rung in-process at high effort. Sonnet is the floor for the Inference fallback.
 */
const CHEAP_TIER = "haiku";
/** The rung that exists for near-mechanical work: Haiku (effort high) only. */
const CHEAP_RUNG = "low";

/**
 * The work ladder held to its policy (2026-09-21):
 *   · every rung names at least one agent, and every named agent exists and resolves to a lane;
 *   · low is the cheap rung for near-mechanical work — Haiku in-process at effort high only (2026-10-07);
 *   · medium, high and max may be either vendor, because the lane at a rung is picked by the kind of
 *     work needs (PREFERENCES § Routing): Opus for judgment, Sonnet for execution,
 *     Sol for spec-complete work. An Anthropic rung agent there must pin a real tier other than haiku;
 *     medium holds the Sonnet family (Sonnet at medium effort) and Sol.
 */
export function ladderViolations(routes: AgentRoute[], ladder: Record<string, readonly string[]> = WORK_LADDER): string[] {
  const out: string[] = [];
  for (const [level, agents] of Object.entries(ladder)) {
    if (agents.length === 0) out.push(`${level}: no agent`);
    for (const agent of agents) {
      const r = routes.find((x) => x.agent === agent);
      if (!r || r.runtime === "unresolved") { out.push(`${level} → ${agent}: no such agent or no lane`); continue; }
      const openaiCodex = r.runtime === "codex" && r.vendor === "openai";
      if (level === CHEAP_RUNG) {
        if (r.runtime !== "claude" || r.lane !== CHEAP_TIER || r.effort !== "high") out.push(`${level} → ${agent}: the low rung must be Haiku in-process at effort high (is ${r.runtime}/${r.vendor}, lane ${r.lane ?? "none"}, effort ${r.effort ?? "none"})`);
        continue;
      }
      if (openaiCodex) continue;
      // The Anthropic side of a rung: a real tier pin, and never a banned tier.
      if (r.runtime !== "claude" || r.vendor !== "anthropic" || r.lane === "inherit") out.push(`${level} → ${agent}: must be an OpenAI codex lane or an Anthropic tier agent (is ${r.runtime}/${r.vendor}, lane ${r.lane ?? "none"})`);
      else if (r.lane === CHEAP_TIER) out.push(`${level} → ${agent}: haiku carries only the low rung — Sonnet is the floor above it`);
    }
  }
  return out;
}

/** Effort the rule forbids (RouterSystem § effort: never below medium, never max): settings files, Claude agents, and the `effort:` key of commands and skills (F20, R207). */
const BANNED_EFFORT = new Set(["low", "minimal", "max"]);

export type FrontmatterEffort = { path: string; effort: string };

/** The `effort:` key in a markdown file's leading frontmatter, lower-cased, or null. Body text never counts. */
export function frontmatterEffort(text: string): string | null {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!fm) return null;
  // A trailing YAML comment (`effort: max # note`) must not hide the value (F20 checker, 2026-11-04).
  const e = /^effort:\s*["']?([A-Za-z]+)["']?\s*(?:#.*)?$/m.exec(fm[1]);
  return e ? e[1].toLowerCase() : null;
}

/** Every `.md` under `commands/` and every `SKILL.md` under `skills/`, at any depth, that sets `effort:`, root-relative and sorted (R207). */
export function frontmatterEfforts(root: string): FrontmatterEffort[] {
  const files: string[] = [];
  // Any depth: synced skills sit at skills/synced/<id>/<name>/SKILL.md (F20 checker, 2026-11-04). node_modules never holds ours.
  // Never descends into node_modules or dot dirs, and stops five levels down. Under skills/ a folder holding SKILL.md is a
  // skill and is not entered: a skill holds no skills, and its Tools and runs are most of the tree, so pruning keeps this fast.
  const walk = (dir: string, keep: (name: string) => boolean, skillRoots: boolean, depth = 0): void => {
    let entries: import("node:fs").Dirent[];
    try { entries = readdirSync(join(root, dir), { withFileTypes: true }); } catch { return; }
    const isSkill = skillRoots && entries.some((e) => e.isFile() && e.name === "SKILL.md");
    for (const e of entries) {
      if (e.isDirectory()) { if (!isSkill && depth < 5 && e.name !== "node_modules" && !e.name.startsWith(".")) walk(`${dir}/${e.name}`, keep, skillRoots, depth + 1); }
      else if (e.isFile() && keep(e.name)) files.push(`${dir}/${e.name}`);
    }
  };
  walk("commands", (n) => n.endsWith(".md"), false);
  walk("skills", (n) => n === "SKILL.md", true);
  const out: FrontmatterEffort[] = [];
  for (const f of files.sort()) {
    let effort: string | null = null;
    try { effort = frontmatterEffort(readFileSync(join(root, f), "utf8")); } catch { /* unreadable reads as unset */ }
    if (effort) out.push({ path: f, effort });
  }
  return out;
}

export function effortViolations(routes: AgentRoute[], settings: { path: string; json: any }[] = [], frontmatter: FrontmatterEffort[] = []): string[] {
  const out: string[] = [];
  // A settings file is a standing choice, so xhigh there is banned too: xhigh comes only from the principal's depth ask (rule 14, R252).
  const standing = (lvl: unknown): lvl is string => typeof lvl === "string" && (BANNED_EFFORT.has(lvl) || lvl === "xhigh");
  for (const s of settings) {
    const top = s.json?.effortLevel;
    if (standing(top)) out.push(`${s.path}: effortLevel "${top}"`);
    for (const [model, cfg] of Object.entries(s.json?.modelSettings ?? {})) {
      const lvl = (cfg as any)?.effortLevel;
      if (standing(lvl)) out.push(`${s.path}: modelSettings.${model}.effortLevel "${lvl}"`);
    }
  }
  for (const r of routes) if (r.runtime === "claude" && r.effort && BANNED_EFFORT.has(r.effort)) out.push(`agents/${r.agent}.md: effort: ${r.effort}`);
  for (const f of frontmatter) if (BANNED_EFFORT.has(f.effort)) out.push(`${f.path}: effort: ${f.effort}`);
  return out;
}

/**
 * R330: every agent file runs at high. Its frontmatter sets
 * `effort: high`, and no line passes a lower level by `--effort`, `--reasoning-effort`, `--thinking-level` or codex's
 * `model_reasoning_effort`; a list of choices (`low|medium|high`) is not an invocation.
 */
export function agentEffortViolations(agents: { path: string; text: string }[]): string[] {
  const out: string[] = [];
  for (const a of agents) {
    const fm = frontmatterEffort(a.text);
    if (fm !== "high") out.push(`${a.path}: effort: ${fm ?? "unset"} (every agent runs at high)`);
    // Any line, any spelling: --effort, --reasoning-effort, --thinking-level or codex's model_reasoning_effort, with a space or `=`.
    const flag = a.text.match(/(?:--(?:reasoning-)?effort|--thinking-level|model_reasoning_effort)[\s=]+["']?(low|medium|minimal|max)\b(?!\s*\|)/)?.[1];
    if (flag) out.push(`${a.path}: an invocation passes --effort ${flag} (every agent runs at high)`);
  }
  return out;
}

/** Every agent file under a root's `agents/`, root-relative and sorted, for agentEffortViolations. */
export function agentFiles(root: string): { path: string; text: string }[] {
  const dir = join(root, "agents");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".md") && f !== "README.md").sort().map((f) => ({ path: `agents/${f}`, text: readFileSync(join(dir, f), "utf8") }));
}

/** Roster/registry parity, ladder policy, the Haiku fences and the effort range; every violation makes `ok` false. */
export function status(routes: AgentRoute[], aliases: Record<string, string> = INTELLIGENCE_AGENT, registry: Record<string, string> = CROSS_VENDOR, ladderTable: Record<string, readonly string[]> = WORK_LADDER, effortTable: Readonly<Record<string, string>> = EFFORT_MODEL, settings: { path: string; json: any }[] = [], frontmatter: FrontmatterEffort[] = [], agentEffort: string[] = []): Status {
  const unresolved = routes.filter((r) => r.runtime === "unresolved").map((r) => r.agent);
  const dangling = Object.entries(aliases)
    .filter(([, agent]) => { const r = routes.find((x) => x.agent === agent); return !r || r.runtime === "unresolved"; })
    .map(([phrase, agent]) => `${phrase} → ${agent}`);
  const ladder = ladderViolations(routes, ladderTable);
  // R21: Haiku runs only as an in-process cheap-rung agent: never a codex wrapper, never an EFFORT_MODEL level.
  const cheapTiers = [
    ...routes.filter((r) => r.runtime === "codex" && r.modelPin === CHEAP_TIER).map((r) => `agents/${r.agent}.md: model: ${r.modelPin} on a codex wrapper`),
    ...Object.entries(effortTable).filter(([, tier]) => tier === CHEAP_TIER).map(([level, tier]) => `EFFORT_MODEL.${level}: ${tier}`),
  ];
  const badEffort = [...effortViolations(routes, settings, frontmatter), ...agentEffort];
  return { ok: unresolved.length === 0 && dangling.length === 0 && ladder.length === 0 && cheapTiers.length === 0 && badEffort.length === 0, unresolved, dangling, ladder, cheapTiers, badEffort, agents: routes.length, lanes: Object.keys(registry).length };
}

function table(routes: AgentRoute[]): string {
  const rows = routes.map((r) => [r.agent, r.runtime, r.lane ?? "—", r.vendor, r.effort ?? (r.lane === "inherit" ? "session" : "—"), r.sandbox ?? (r.runtime === "claude" ? "harness" : "—"), r.readOnly ? "read-only" : "writes"]);
  const head = ["agent", "runtime", "lane", "vendor", "effort", "sandbox", "access"];
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (r: string[]) => r.map((c, i) => c.padEnd(w[i])).join("  ");
  return [line(head), line(w.map((n) => "─".repeat(n))), ...rows.map(line)].join("\n");
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const json = argv.includes("--json");
  const args = argv.filter((a) => a !== "--json");
  const cmd = args[0] ?? "lanes";
  // Every command reads the roster from the install root, ~/.claude only on a default install (public PR #3156, @photomohsen).
  const claudeDir = process.env.CLAUDE_DIR ?? getClaudeDir();
  const routes = roster(join(claudeDir, "agents"));
  if (cmd === "lanes") {
    if (json) console.log(JSON.stringify({ routes, ladder: WORK_LADDER, tiers: EFFORT_MODEL, levels: INTELLIGENCE_AGENT }, null, 2));
    else {
      console.log(table(routes));
      console.log(`\nWork ladder (WORK_LADDER): ${Object.entries(WORK_LADDER).map(([k, v]) => `${k}→${v.join("/")}`).join("  ")}`);
      console.log(`Claude tiers (EFFORT_MODEL — wrappers and the Inference fallback, not dispatch lanes): ${Object.entries(EFFORT_MODEL).map(([k, v]) => `${k}→${v}`).join("  ")}`);
      console.log(`Spoken levels (INTELLIGENCE_AGENT): ${Object.entries(INTELLIGENCE_AGENT).map(([k, v]) => `"${k}"→${v}`).join("  ")}`);
    }
  } else if (cmd === "resolve") {
    const phrase = args.slice(1).join(" ");
    if (!phrase) { console.error("usage: Router.ts resolve <phrase>"); process.exit(2); }
    const r = resolve(phrase, routes);
    if (json) console.log(JSON.stringify(r, null, 2));
    else if (!r.agent) { console.log(`"${phrase}" is not a spoken level (known: ${Object.keys(INTELLIGENCE_AGENT).join(", ")})`); process.exit(1); }
    else console.log(`"${phrase}" → ${r.agent} → ${r.route?.lane ?? "NO LANE"} (${r.route?.vendor ?? "?"}${r.route?.effort ? `, ${r.route.effort} effort` : ""})`);
  } else if (cmd === "status") {
    const settingsFiles = [join(claudeDir, "settings.json"), lifeosPath("USER", "CONFIG", "settings.user.json")]
      .filter((f) => existsSync(f))
      .map((f) => { try { return { path: f.replace(process.env.HOME ?? "", "~"), json: JSON.parse(readFileSync(f, "utf8")) }; } catch { return null; } })
      .filter((x): x is { path: string; json: any } => x !== null);
    const s = status(routes, INTELLIGENCE_AGENT, CROSS_VENDOR, WORK_LADDER, EFFORT_MODEL, settingsFiles, frontmatterEfforts(claudeDir), agentEffortViolations(agentFiles(claudeDir)));
    if (json) console.log(JSON.stringify(s, null, 2));
    else {
      console.log(`${s.ok ? "✓" : "✗"} router: ${s.agents} agents, ${s.lanes} lanes`);
      for (const a of s.unresolved) console.log(`  ✗ ${a}: model: is neither a CROSS_VENDOR lane, a Claude tier alias, nor inherit`);
      for (const d of s.dangling) console.log(`  ✗ alias dangles: ${d}`);
      for (const l of s.ladder) console.log(`  ✗ ladder: ${l}`);
      for (const h of s.cheapTiers) console.log(`  ✗ R21: ${h}`);
      for (const e of s.badEffort) console.log(`  ✗ effort (agents at high; never below medium, never max, no standing xhigh): ${e}`);
    }
    process.exitCode = s.ok ? 0 : 1;
  } else if (cmd === "models") {
    const { modelMap, formatModelMap } = await import("./ModelMap");
    const entries = modelMap(claudeDir, routes);
    console.log(json ? JSON.stringify(entries, null, 2) : formatModelMap(entries, args.includes("--files")));
  } else {
    console.error("usage: Router.ts lanes | resolve <phrase> | status | models [--files]");
    process.exit(2);
  }
}
