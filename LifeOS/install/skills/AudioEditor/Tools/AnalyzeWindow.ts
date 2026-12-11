/**
 * AnalyzeWindow.ts — one transcript window through the model, read back strictly.
 * A failed call or a reply that is not a JSON array is an error the caller counts;
 * it is never read as "no edits in this window".
 */
import { inference, type InferenceOptions, type InferenceResult } from "../../../LIFEOS/TOOLS/Inference.ts";

export interface EditDecision {
  type: string;
  start: number;
  end: number;
  reason: string;
  context: string;
  confidence: number;
}

export type WindowInfer = (o: InferenceOptions) => Promise<Pick<InferenceResult, "success" | "output" | "error">>;

/** The edit list in a reply, or an error when the reply holds no JSON array. */
export function readEdits(text: string): { edits: EditDecision[] } | { error: string } {
  const match = text.match(/\[[\s\S]*\]/);
  if (!match) return { error: "reply held no JSON array" };
  let parsed: unknown;
  try { parsed = JSON.parse(match[0]); } catch { return { error: "reply array did not parse" }; }
  if (!Array.isArray(parsed) || parsed.some((e) => !e || typeof e !== "object")) return { error: "reply was not an array of edits" };
  return { edits: parsed as EditDecision[] };
}

export async function analyzeWindow(
  systemPrompt: string,
  windowText: string,
  infer: WindowInfer = inference,
): Promise<{ edits: EditDecision[] } | { error: string }> {
  const result = await infer({
    systemPrompt,
    userPrompt: `Analyze this transcript section and return the JSON array of edits:\n\n${windowText}`,
    level: "medium",
    timeout: 240_000,
    expectJson: true,
    persistSession: false,
  });
  if (!result.success) return { error: result.error || "inference failed" };
  return readEdits(result.output);
}
