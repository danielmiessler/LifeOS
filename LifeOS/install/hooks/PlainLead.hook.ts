#!/usr/bin/env bun
/**
 * PlainLead.hook.ts — Stop (async), shadow only. Reads the lead of each final work answer.
 *
 * The first line of an answer is the one that gets read. This hook asks Assay two things about it,
 * under the registered caller `plain-lead`: is it written in plain words, and does it say where the
 * work stands (done, running, needs you, failed, or unclear). Code decides what a pattern can see (a
 * file path, a criterion tag, a code token, a machine figure); the judgment layer reads the rest in
 * one call. The questions, policy and thresholds are the designed system beside this file, the same
 * file the suite measures, asked through Assay's `askOne` so production sends what the holdout saw.
 *
 * It never blocks, shows nothing, and changes no answer. Each judged lead leaves one Assay ledger line
 * and one review row (the lead with both outcomes) for the principal to label; the caller stays in
 * shadow until `Assay.ts report --caller plain-lead` shows it agrees with the principal.
 *
 * A final work answer is one that carries the closer line and whose turn made at least one tool call.
 * Off by default. Run this hook with --help to see what the opt-in shares.
 *
 * Suite: `bun LIFEOS/ASSAY/QuestionSystem.ts run hooks/plain-lead/plain-lead.system.json --cases hooks/plain-lead/plain-lead.cases.jsonl --split holdout`
 * ISA: the FunctionHooks ISA (ISC-277); design record: interaction-upgrade ISA ISC-5.
 *
 * @version 1.0.0.2
 *
 * Uses Assay's judgment layer (LIFEOS/DOCUMENTATION/Assay/AssaySystem.md).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { redactForEngine, resolveApiKey } from "../LIFEOS/ASSAY/Engine";
import { askOne, loadSystem, registryThresholds, truncateText, type JudgeFn } from "../LIFEOS/ASSAY/QuestionSystem";
import { lifeosPath } from "../LIFEOS/TOOLS/Paths";
import { extractLead, facts as readFacts } from "./lib/lead-facts";
import { declaredState } from "./lib/answer-state-core";
import { parseTurnEvents, type TxEvent } from "./lib/transcript-evidence";
import { parseTranscriptFromInput } from "./lib/hook-io";
import { appendPrivateRecord } from "./lib/event-capture";
import { redactLabelled } from "./lib/label-redact";

export const CALLER = "plain-lead";
export const SYSTEM_PATH = join(import.meta.dir, "plain-lead", "plain-lead.system.json");
const CLOSER_RE = /^🗣️\s*\S/mu;
const LEAD_REVIEW_MAX_CHARS = 600;
const OPT_IN_HELP = [
  "PlainLead is off by default. Set PLAIN_LEAD_ENABLED=1 in the hook environment to enable it.",
  `It sends up to ${LEAD_REVIEW_MAX_CHARS} characters from the lead of an eligible final work answer to Cloudflare Workers AI, in at most one request per eligible Stop.`,
  "It stores a local review row in LIFEOS/MEMORY/OBSERVABILITY/plain-lead.jsonl. PLAIN_LEAD_OFF=1 disables the hook.",
].join("\n");

export function reviewLogPath(): string { return lifeosPath("MEMORY", "OBSERVABILITY", "plain-lead.jsonl"); }

/** One judged lead, as the principal reviews it. `lead_sha256` is the ledger join key (the lead before any cap). */
export type ReviewRow = {
  ts: string; session: string; lead_sha256: string; lead: string; cut: boolean;
  plain: string; plain_rule: string | null; stands: string; stands_rule: string | null; seen: string[];
  declared: "done" | "question" | "failed" | "running" | null;
};

type Input = { transcript_path?: unknown; session_id?: unknown; stop_hook_active?: unknown; last_assistant_message?: unknown };
type Deps = { judge?: JudgeFn; events?: TxEvent[]; hasKey?: boolean; logPath?: string; now?: Date; systemPath?: string };

/** Judge one final work answer's lead. Returns the review row it wrote, or null when it did not run. Never throws. */
export async function run(input: Input, deps: Deps = {}, env: NodeJS.ProcessEnv = process.env): Promise<ReviewRow | null> {
  try {
    // An injected judge is explicitly selected by the caller and bypasses the default Workers AI path.
    if (env.PLAIN_LEAD_OFF === "1" || (env.PLAIN_LEAD_ENABLED !== "1" && !deps.judge)) return null;
    if (env.CLAUDE_CODE_AGENT_TASK_ID) return null; // a subagent's hand-back is raw data, not an answer to the principal
    if (input.stop_hook_active === true || typeof input.session_id !== "string") return null;
    // The harness hands over the final message; an older build that hands over none falls back to this turn's own text.
    const handed = typeof input.last_assistant_message === "string" ? input.last_assistant_message : "";
    const answer = handed || (typeof input.transcript_path === "string" ? (await parseTranscriptFromInput(input as never)).currentResponseText ?? "" : "");
    if (!CLOSER_RE.test(answer)) return null;
    const lead = extractLead(answer);
    if (!lead || lead.startsWith("🗣️")) return null;
    const events = deps.events ?? (typeof input.transcript_path === "string" ? parseTurnEvents(input.transcript_path, { scope: "prompt" }) : []); // prompt: the lead reports the work done since the principal asked (Upgrades c62f69)
    if (events.length === 0) return null;
    if (!(deps.hasKey ?? resolveApiKey() !== null)) return null;

    const system = loadSystem(deps.systemPath ?? SYSTEM_PATH);
    const read = readFacts(lead);
    const sha = createHash("sha256").update(lead, "utf8").digest("hex");
    const r = await askOne(system, { state: { lead }, facts: read.facts }, {
      caller: CALLER, session: input.session_id, turn: sha.slice(0, 16), extra: { state_sha256: { lead: sha } }, timeoutMs: 8000,
      thresholds: registryThresholds(CALLER), ...(deps.judge ? { judge: deps.judge } : {}),
    });
    const trace = (id: string) => r.traces.find((t) => t.decision === id);
    const reviewLead = truncateText(
      redactForEngine(redactLabelled(lead), Number.MAX_SAFE_INTEGER),
      Math.min(LEAD_REVIEW_MAX_CHARS, system.state.lead?.max_chars ?? LEAD_REVIEW_MAX_CHARS),
      system.state.lead?.truncate,
    );
    const row: ReviewRow = {
      ts: (deps.now ?? new Date()).toISOString(), session: input.session_id, lead_sha256: sha, lead: reviewLead, cut: r.truncated.length > 0,
      plain: trace("plain")?.outcome ?? "", plain_rule: trace("plain")?.rule ?? null,
      stands: trace("stands")?.outcome ?? "", stands_rule: trace("stands")?.rule ?? null,
      seen: read.why.map((finding) => finding.split(":", 1)[0]!),
      // What the first line's mark declared (done, question, failed, running) or null: read beside `stands`, it says how often the mark and the words agree.
      declared: declaredState(answer),
    };
    appendPrivateRecord(deps.logPath ?? reviewLogPath(), row);
    return row;
  } catch {
    return null;
  }
}

if (import.meta.main) {
  if (process.argv.includes("--help")) {
    console.log(OPT_IN_HELP);
    process.exit(0);
  }
  let input: Input = {};
  try { input = JSON.parse(readFileSync(0, "utf8") || "{}"); } catch { /* no input, nothing to judge */ }
  await run(input);
  process.exit(0);
}
