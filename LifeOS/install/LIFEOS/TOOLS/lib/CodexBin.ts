/**
 * CodexBin.ts — where the codex CLI lives on this host (public issue #2551, @hjbrandt).
 *
 * Callers used to look only at ~/.bun/bin/codex, so a standalone Codex install (~/.local/bin/codex) made every
 * Sol run report "unavailable" and the lane quietly fell back to Claude. Order matters: the bun path stays first,
 * so a host that has it resolves exactly as before; the other well-known homes follow; `codex` on PATH is last.
 * Pure of side effects beyond stat calls; `onPath` is injectable for tests.
 */
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function codexCandidates(home: string = homedir()): string[] {
  return [
    join(home, ".bun", "bin", "codex"),
    join(home, ".local", "bin", "codex"),
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
  ];
}

function executable(path: string): boolean {
  try { accessSync(path, constants.X_OK); return true; } catch { return false; }
}

/** The first executable codex, or null when none is installed. */
export function resolveCodexBin(home: string = homedir(), onPath: () => string | null = () => Bun.which("codex")): string | null {
  for (const candidate of codexCandidates(home)) if (executable(candidate)) return candidate;
  return onPath();
}
