/**
 * ModelUse — the per-session log of model calls the harness transcript never sees.
 *
 * A direct vendor call (GrokQuery, GeminiSearch, Inference, ApiLane, a Worker run) spends tokens outside every Claude
 * transcript, so the statusline ladder could not light that model. Each of those tools appends one line here, keyed by
 * the session id Claude Code puts in every Bash call's environment. An agent's Bash shares its parent's session id, so
 * the same line lands whether the principal's session called the tool directly or an agent called it, and the lane
 * lights either way. ModelMix reads it back.
 *
 * Recording never throws into the caller: observability must not break a model call.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getLifeosDir, lifeosPath } from "../Paths";
import { invariant } from "../Invariant";
import { readJson } from "../TextStore";

/** `effort` is the reasoning effort the call was sent at, when the caller set one (Router ISA R200). */
export interface ModelUse { ts: string; model: string; output: number; effort?: string }

const SESSION = /^[A-Za-z0-9_-]{1,128}$/;
/** Reasoning-effort words any vendor uses (Claude, codex); the ladder draws only the five it has codes for. */
const EFFORT = /^(none|minimal|low|medium|high|xhigh|max|ultra)$/;

export const modelUseDir = (): string => join(getLifeosDir(), "MEMORY", "STATE", "model-use");

/** The calling session's id, or null outside a Claude Code session (launchd jobs, a bare terminal). */
export function sessionOf(env: Record<string, string | undefined> = process.env): string | null {
  const id = env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID || "";
  return SESSION.test(id) ? id : null;
}

/**
 * Append one call to this session's log. A missing session or an unwritable log records nothing. `effort` is the
 * reasoning effort the call was sent at; a caller that set none passes nothing and the ladder draws no tag for it.
 */
export function recordModelUse(model: string, outputTokens: number, env: Record<string, string | undefined> = process.env, effort?: string): void {
  // Under bun test, mocked vendor calls would light the live session's ladder; only a test-supplied env records.
  if (env === process.env && env.NODE_ENV === "test") return;
  const session = sessionOf(env);
  if (!session || !model) return;
  const output = Number.isFinite(outputTokens) && outputTokens > 0 ? Math.round(outputTokens) : 0;
  try {
    invariant(typeof model === "string" && model.length <= 200 && !/[\n\r]/.test(model), "model id must be one short line");
    invariant(output >= 0, "output tokens must be non-negative");
    const dir = modelUseDir();
    mkdirSync(dir, { recursive: true });
    const level = typeof effort === "string" && EFFORT.test(effort) ? effort : undefined;
    appendFileSync(join(dir, `${session}.jsonl`), JSON.stringify({ ts: new Date().toISOString(), model, output, ...(level ? { effort: level } : {}) } satisfies ModelUse) + "\n");
  } catch { /* observability never breaks the call it observes */ }
}

/** Every well-formed line of a session's log; malformed lines are skipped. */
export function readModelUse(session: string): ModelUse[] {
  if (!SESSION.test(session)) return [];
  const file = join(modelUseDir(), `${session}.jsonl`);
  if (!existsSync(file)) return [];
  const out: ModelUse[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const e = JSON.parse(line) as Partial<ModelUse>;
      if (typeof e.model === "string" && e.model && typeof e.output === "number" && e.output >= 0) out.push({ ts: String(e.ts ?? ""), model: e.model, output: e.output, ...(typeof e.effort === "string" && EFFORT.test(e.effort) ? { effort: e.effort } : {}) });
    } catch { /* a torn line from a concurrent append */ }
  }
  return out;
}

/** Optional statusline placement for Neon, read from USER/CONFIG/ladder-rank.json. */
function neonRankAfter(): "low" | "medium" | "high" | "max" | undefined {
  try {
    const anchor = readJson<{ neonRankAfter?: unknown } | null>(lifeosPath("USER", "CONFIG", "ladder-rank.json"), null)?.neonRankAfter;
    if (anchor === "low" || anchor === "medium" || anchor === "high" || anchor === "max") return anchor;
  } catch { /* an unreadable config leaves the normal ranking in place */ }
  return undefined;
}

/**
 * The one roster of non-Claude ladder lanes: how a model id maps to its lane, and the label, colours and draw slot the
 * statusline ladder uses (the Claude rungs sit at slots 40, 50, 80 and 100 in STATUSLINE/sections/Ladder.ts). A lane is
 * drawn only while some models.ts id still maps to it, so retiring a model's last id takes it off the ladder with no edit
 * here.
 * Adding a model is one entry here. Claude ids map to no lane; ModelMix gives them their effort rung. A lane marked
 * `drawLast` is drawn rightmost, as the smartest, whatever the ladder-rank scores say. A configured
 * `rankAfter` places the lane just right of its anchor rung. Otherwise its score determines its rank.
 */
/** Each lane wears its maker's brand (Router ISA R450): Google lanes the Gemini blue, violet and rose; OpenAI lanes white, grey and ChatGPT green; xAI silver; Qwen its indigo; Nemotron NVIDIA green. */
export const LANE_ROSTER = [
  // Match Neon before the broader Gemini matcher.
  { lane: "neon", label: "NEON", slot: 11, rgb: [71, 150, 227], dim: [85, 120, 160], matches: (m: string) => m.includes("gemini-4-neon"), get rankAfter() { return neonRankAfter(); } },
  // Carbon sits ahead of the gemini catch-all so its tokens are never drawn as Argon's (2026-11-11).
  { lane: "carbon", label: "CARBON", slot: 12, rgb: [145, 119, 199], dim: [115, 105, 150], matches: (m: string) => m.includes("gemini-4-carbon") },
  { lane: "gemini", label: "ARGON", slot: 10, rgb: [202, 102, 115], dim: [150, 100, 108], matches: (m: string) => m.includes("gemini") },
  { lane: "grok", label: "GROK", slot: 20, rgb: [200, 202, 212], dim: [135, 137, 145], matches: (m: string) => m.includes("grok") },
  // Local lanes (Router ISA R185): the top three mainstream models on our Ollama hosts, drawn while the local-host cache
  // shows an up host with one installed.
  { lane: "nemotron", label: "NEMOTRON", slot: 32, rgb: [118, 185, 0], dim: [110, 145, 70], matches: (m: string) => m.startsWith("nemotron-3.5-super"), local: true },
  { lane: "qwen", label: "QWEN", slot: 34, rgb: [97, 92, 237], dim: [100, 98, 170], matches: (m: string) => m.startsWith("qwen3.8-flash-next"), local: true },
  // Inkling 2 Mini (Agents F13, Fleet alias `inkling`): without a lane here the ladder and the Fleet SERVING cell never
  // name it, though the local lane serves it.
  { lane: "inkling", label: "INKLING", slot: 38, rgb: [255, 170, 210], dim: [175, 130, 155], matches: (m: string) => m.startsWith("inkling-"), local: true },
  { lane: "luna", label: "LUNA", slot: 60, rgb: [170, 170, 170], dim: [115, 115, 115], matches: (m: string) => m.startsWith("gpt-") && m.includes("-luna") },
  { lane: "sol", label: "SOL", slot: 70, rgb: [16, 163, 127], dim: [65, 125, 110], matches: (m: string) => m.startsWith("gpt-") && m.includes("-sol") },
  { lane: "astra", label: "ASTRA", slot: 90, rgb: [245, 245, 245], dim: [150, 150, 150], matches: (m: string) => m.startsWith("gpt-") && m.includes("-astra") },
] as const;

export type UseLane = (typeof LANE_ROSTER)[number]["lane"];
export const USE_LANES: UseLane[] = LANE_ROSTER.map((r) => r.lane);

export function laneForUse(model: string): UseLane | null {
  const m = model.toLowerCase();
  return LANE_ROSTER.find((r) => r.matches(m))?.lane ?? null;
}

/** The lanes some registry id still maps to: the ones the ladder draws. */
export function liveLanes(ids: readonly string[]): Set<UseLane> {
  const live = new Set<UseLane>();
  for (const id of ids) { const lane = laneForUse(id); if (lane) live.add(lane); }
  return live;
}
