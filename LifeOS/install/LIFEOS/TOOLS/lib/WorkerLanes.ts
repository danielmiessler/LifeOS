export type Runner = "codex" | "gemini" | "claude";

/** The reasoning efforts a worker accepts: never max; low only on a Gemini lane, where it is Neon's quick-read level (PREFERENCES § Routing). */
export const EFFORTS = ["low", "medium", "high", "xhigh"] as const;
export type Effort = (typeof EFFORTS)[number];

/**
 * Worker name → CROSS_VENDOR lane, the harness that runs it, its default effort and timeout. Astra is build mode here.
 * The Google lanes run the Gemini CLI through GeminiProgress.ts,
 * which writes the same result files, so wait and check-handback read them unchanged. Every lane defaults to high.
 * Neon at high can spend its whole output budget
 * thinking on a long problem, and the run then says so (PREFERENCES § Routing).
 */
export const WORKERS: Record<string, { name: string; lane: string; runner: Runner; effort: Effort; timeoutMs: number }> = {
  sol: { name: "Sol", lane: "sol", runner: "codex", effort: "high", timeoutMs: 1_800_000 },
  astra: { name: "Astra", lane: "astra", runner: "codex", effort: "high", timeoutMs: 1_800_000 },
  neon: { name: "Neon", lane: "neon", runner: "gemini", effort: "high", timeoutMs: 1_800_000 },
  carbon: { name: "Carbon", lane: "carbon", runner: "gemini", effort: "high", timeoutMs: 1_800_000 },
  // Fleet ISA F16 (ISC-128): Claude Code on a fleet machine, under that machine's own token, inside the OS sandbox. --host only.
  opus: { name: "Opus", lane: "opus", runner: "claude", effort: "high", timeoutMs: 1_800_000 },
  sonnet: { name: "Sonnet", lane: "sonnet", runner: "claude", effort: "high", timeoutMs: 1_800_000 },
};
