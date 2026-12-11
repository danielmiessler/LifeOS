/**
 * @version 1.0.0.2
 * hook-stdin.ts — the one stdin reader for hook shims.
 *
 * Twenty-four hooks each carried their own copy of a 10-line stdin reader.
 * Modules that export `run(input)` now keep only a two-line `import.meta.main`
 * shim built on this. Returns the parsed object, or null on empty/invalid/timeout.
 */

const STDIN_CAP_BYTES = 10_000_000;

export async function readStdinJson(timeoutMs = 2000): Promise<Record<string, unknown> | null> {
  const { text, status } = await readStdin(timeoutMs, STDIN_CAP_BYTES);
  if (status !== "complete") return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** A caller with an explicit cap can also detect failure by the oversized result (public issue #2867). */
export async function readStdinText(timeoutMs = 2000, capBytes?: number): Promise<string> {
  const limit = capBytes === undefined || !Number.isFinite(capBytes)
    ? STDIN_CAP_BYTES
    : Math.min(Math.max(0, Math.floor(capBytes)), STDIN_CAP_BYTES);
  const { text, status } = await readStdin(timeoutMs, limit);
  if (status === "complete") return text;
  return status === "overflow" && capBytes !== undefined && text.length > capBytes ? text : "";
}

type ReadStatus = "complete" | "overflow" | "incomplete";

function readStdin(timeoutMs: number, limit: number): Promise<{ text: string; status: ReadStatus }> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    const chunks: Buffer[] = [];
    let bytes = 0;
    const finish = (status: ReadStatus) => {
      clearTimeout(timer);
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("error", onError);
      if (status !== "complete") stdin.pause();
      const text = status === "incomplete" ? "" : Buffer.concat(chunks).toString("utf8");
      resolve({ text, status });
    };
    const onData = (chunk: Buffer) => {
      // Keep one extra byte to preserve the explicit-cap overflow signal for raw readers.
      chunks.push(chunk.subarray(0, limit - bytes + 1));
      bytes += chunk.length;
      if (bytes > limit) finish("overflow");
    };
    const onEnd = () => finish("complete");
    const onError = () => finish("incomplete");
    const timer = setTimeout(onError, timeoutMs);
    stdin.on("data", onData);
    stdin.once("end", onEnd);
    stdin.once("error", onError);
  });
}

/** Standard shim output: JSON with additionalContext when there is any, nothing otherwise. */
export function emitContext(event: string, text: string | null | undefined): void {
  if (!text) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }) + "\n");
}
