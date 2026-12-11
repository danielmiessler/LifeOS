#!/usr/bin/env bun
/**
 * @version 1.0.4.1
 * CommitmentDetect.ts — Haiku-backed detector for outbound commitments.
 *
 * Reads a message (from stdin or --text), returns JSON:
 *   {
 *     detected: boolean,
 *     subject?: string,       // what was promised
 *     beneficiary?: string,   // who it was promised to
 *     due?: string,           // ISO date if a deadline was named
 *     confidence?: number,    // 0..1
 *     reasoning?: string
 *   }
 *
 *   bun ~/.claude/LIFEOS/TOOLS/CommitmentDetect.ts --text "I'll send Alex the brief by Friday"
 *   echo "thanks" | bun ~/.claude/LIFEOS/TOOLS/CommitmentDetect.ts --stdin
 *
 * Asks Assay's judgment layer first: once that question may act, a "no" answers without Haiku. Otherwise routes
 * through Inference.ts level: low (Haiku on the subscription, 15s timeout), and records both answers.
 * A message that cannot hold a promise (an emoji, "ok", "thanks", "sounds good") is answered in code, with no judgment call
 * and no model. A failed read (timeout, unparseable reply) is never an answer: the library returns `error` and the CLI
 * prints it and exits 2, so a caller never mistakes a failure for "no commitment". The library never throws.
 */

import { inference } from "./Inference";
import { checkThisOne, judgeOrNull, judgedValue, recordPair } from "../ASSAY/HaikuSwap";
import type { Questions } from "../ASSAY/Engine";

/** The yes/no gate on Assay's judgment layer: once it may act, a "no" skips Haiku; a "yes" still needs Haiku for the details. */
export const COMMITMENT_QUESTIONS: Questions = { commitment: { type: "noul", instructions: "Does this outbound message commit its sender to do, send, deliver, or follow up on something, now or by a named time? Pleasantries, thanks and questions are not commitments." } };
import { getPrincipalName } from "../../hooks/lib/identity";

// Principal name resolved at runtime, never a literal: a hardcoded name ships
// as an unsubstituted {{PRINCIPAL_FULL_NAME}} placeholder in the public
// payload's live code (public issue #1770 §6 class, @bnkath2o; G23 gate).
const SYSTEM_PROMPT = `You analyze outbound messages from ${getPrincipalName()} to detect commitments — promises to do something, send something, deliver something, or follow up by a specific time.

A commitment has:
- A subject (what is promised — concrete action or artifact)
- A beneficiary (who it is promised to — name or pronoun)
- Optionally a due date or relative deadline ("by Friday", "tomorrow", "next week", "EOD")

NOT commitments:
- Past-tense statements ("I sent you the brief")
- Hypotheticals ("we could do X")
- General intentions without a recipient ("I should write that post")
- Acknowledgments ("thanks", "sounds good", "got it")
- Questions

Today's date is provided in the user message. If a relative deadline is named, convert to absolute ISO date (YYYY-MM-DD).

Return STRICT JSON only — no prose, no markdown:
{
  "detected": true | false,
  "subject": "string or null",
  "beneficiary": "string or null",
  "due": "YYYY-MM-DD or null",
  "confidence": 0..1,
  "reasoning": "one short sentence"
}

If detected is false, set subject/beneficiary/due to null and confidence to 0.`;

const TRIVIAL_ACK = /^(ok|okay|k|kk|thanks|thank you|thx|ty|thanks so much|thank you so much|sounds good|got it|great|cool|nice|perfect|awesome|yes|yep|yeah|no|nope|np|sure|lol|haha)$/;

/** True for a message that cannot hold a promise: no letters or digits at all (emoji, punctuation), or a bare acknowledgment. Plain code, no model. */
export function isTrivialAck(text: string): boolean {
  const t = text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
  return t === "" || TRIVIAL_ACK.test(t);
}

/** One detection. `error` is set when the answer could not be read (timeout, unparseable), so a caller that must not drop a promise retries on it. */
export interface CommitmentDetection {
  detected: boolean;
  subject: string | null;
  beneficiary: string | null;
  due: string | null;
  confidence: number;
  reasoning: string | null;
  latency_ms?: number;
  error?: string;
}

/**
 * Detects a commitment in one outbound message (Vigil F16 ISC-507: the advocate's promise handler calls this).
 * `today` (YYYY-MM-DD) anchors relative deadlines; it defaults to the UTC date, so a caller that knows the
 * principal's local day passes it. Never throws: a failed read comes back as detected false with `error` set.
 */
export async function detectCommitment(text: string, opts: { today?: string } = {}): Promise<CommitmentDetection> {
  if (isTrivialAck(text)) return { detected: false, subject: null, beneficiary: null, due: null, confidence: 0, reasoning: "trivial acknowledgment: no commitment", latency_ms: 0 };
  const todayIso = opts.today ?? new Date().toISOString().slice(0, 10);
  const userPrompt = `Today is ${todayIso}.\n\nMessage:\n"""${text}"""\n\nDetect commitment. Return JSON only.`;
  const j = await judgeOrNull("commitment-detect", text, COMMITMENT_QUESTIONS);
  const judged = judgedValue(j, "commitment");
  if (j?.commitment?.verdict.act && judged === "no" && !checkThisOne("commitment-detect", text)) {
    return { detected: false, subject: null, beneficiary: null, due: null, confidence: 0, reasoning: "judgment layer: no commitment", latency_ms: 0 };
  }

  const result = await inference({
    systemPrompt: SYSTEM_PROMPT,
    userPrompt,
    level: "low",
    expectJson: true,
    timeout: 15000,
  });

  if (!result.success || !result.parsed) {
    const error = result.error ? `detect_failed: ${result.error}` : "detect_failed: unparseable response";
    return { detected: false, subject: null, beneficiary: null, due: null, confidence: 0, reasoning: error, error };
  }

  const parsed = result.parsed as Record<string, unknown>;
  const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
  const out: CommitmentDetection = {
    detected: Boolean(parsed.detected),
    subject: str(parsed.subject),
    beneficiary: str(parsed.beneficiary),
    due: str(parsed.due),
    confidence: typeof parsed.confidence === "number" ? parsed.confidence : 0,
    reasoning: str(parsed.reasoning),
    latency_ms: result.latencyMs,
  };
  recordPair("commitment-detect", "commitment", text, judged, out.detected ? "yes" : "no");
  return out;
}

/** What the CLI prints and exits with: the detection as it is, `error` kept, and exit 2 when the answer could not be read. */
export function cliOutcome(out: CommitmentDetection): { line: string; exitCode: number } {
  return { line: JSON.stringify(out), exitCode: out.error ? 2 : 0 };
}

/** An unexpected crash: the same shape as a failed read, exit 1. */
export function fatalOutcome(err: unknown): { line: string; exitCode: number } {
  const error = `fatal: ${String(err)}`;
  return { line: JSON.stringify({ detected: false, subject: null, beneficiary: null, due: null, confidence: 0, reasoning: error, error }), exitCode: 1 };
}

async function run(text: string): Promise<void> {
  const { line, exitCode } = cliOutcome(await detectCommitment(text));
  process.stdout.write(line + "\n");
  process.exitCode = exitCode;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function main() {
  const args = process.argv.slice(2);
  let text = "";
  const useStdin = args.includes("--stdin");
  const textIdx = args.indexOf("--text");
  if (textIdx >= 0 && args[textIdx + 1]) {
    text = args[textIdx + 1];
  } else if (useStdin) {
    text = await readStdin();
  } else {
    console.error("usage: CommitmentDetect.ts --text <message> | --stdin");
    process.exit(1);
  }
  if (!text) {
    console.error("CommitmentDetect: empty input");
    process.exit(1);
  }
  await run(text);
}

if (import.meta.main) {
  main().catch((err) => {
    const { line, exitCode } = fatalOutcome(err);
    process.stdout.write(line + "\n");
    process.exit(exitCode);
  });
}
