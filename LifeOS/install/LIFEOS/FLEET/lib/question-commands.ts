import { execFile } from "node:child_process";
import { DEFAULT_ADVISOR_TIMEOUT_MS } from "./advisor-input";
import type { QuestionDeps } from "./gates";
import type { RepoOrchestration } from "./orchestrate-config";

export type Ran = { ok: true; stdout: string | null } | { ok: false; reason: string; code?: number };

const firstLine = (text: string | undefined) => text?.split(/\r?\n/).map(l => l.trim()).find(Boolean)?.slice(0, 300);

type CommandFailure = { code?: string | number; killed?: boolean; signal?: string | null; message?: string };

export function failureReason(e: CommandFailure, stderr: string | undefined, timeout: number): string {
  const what = typeof e.code === "string" ? e.code
    : e.killed && e.signal ? `timed out after ${timeout} ms`
    : typeof e.code === "number" ? `exit ${e.code}`
    : e.signal ? `killed by ${e.signal}`
    : firstLine(e.message) ?? "failed";
  const said = firstLine(stderr);
  return said ? `${what}: ${said}` : what;
}

/** Runs `argv` with no shell and `input` on stdin. A failure keeps the exit code when the command exited by itself. */
export function runCommand(argv: string[], input: string, timeout: number): Promise<Ran> {
  const [file, ...args] = argv;
  return new Promise<Ran>(resolve => {
    const child = execFile(file!, args, { timeout, killSignal: "SIGKILL", maxBuffer: 256 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => resolve(error
        ? { ok: false, reason: failureReason(error, stderr, timeout), ...(typeof error.code === "number" && !error.killed && { code: error.code }) }
        : { ok: true, stdout: stdout.trim() || null }));
    child.stdin?.on("error", error => resolve({ ok: false, reason: failureReason(error, undefined, timeout) }));
    child.stdin?.end(input);
  });
}

async function readOutput(stream: ReadableStream<Uint8Array>, name: string): Promise<string> {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.byteLength;
    if (bytes > 256 * 1024) throw new Error(`${name} exceeded 256 KiB`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function runAdvisorCommand(argv: string[], input: string, timeout: number): Promise<Ran> {
  // Nested Inference must stay in Fleet's group so even a stalled adapter cannot strand a model.
  if (process.env.FLEET_ADVISOR_GROUP === "1") return runCommand(argv, input, timeout);
  try {
    const child = Bun.spawn(argv, {
      detached: true, env: { ...process.env, FLEET_ADVISOR_GROUP: "1" },
      stdin: input ? Buffer.from(input) : "ignore", stdout: "pipe", stderr: "pipe",
    });
    const stop = () => {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* no group: the direct kill below still applies */ }
      try { child.kill("SIGKILL"); } catch { /* already exited */ }
    };
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeout);
    try {
      const [code, stdout, stderr] = await Promise.all([
        child.exited, readOutput(child.stdout, "stdout"), readOutput(child.stderr, "stderr"),
      ]);
      if (code === 0 && !timedOut) return { ok: true, stdout: stdout.trim() || null };
      const signal = timedOut ? "SIGKILL" : child.signalCode;
      const error = signal ? { signal, killed: timedOut } : { code };
      return { ok: false, reason: failureReason(error, stderr, timeout), ...(!signal && { code }) };
    } finally {
      clearTimeout(timer);
      // Inference can exit after signalling a model that has yet to stop.
      if (!timedOut) stop();
    }
  } catch (error) {
    return { ok: false, reason: failureReason(error as NodeJS.ErrnoException, undefined, timeout) };
  }
}

function matches(output: string | null) {
  const hits: { quote: string; source: string }[] = [];
  for (const line of output?.split("\n") ?? []) {
    try {
      const hit = JSON.parse(line);
      if (typeof hit?.quote === "string" && hit.quote.trim() && typeof hit.source === "string" && hit.source.trim())
        hits.push({ quote: hit.quote, source: hit.source });
    } catch { /* A malformed line does not invalidate later matches. */ }
  }
  return hits;
}

const shown = (argv: string[]) => {
  const line = argv.map(a => /[\s"']/.test(a) || !a ? JSON.stringify(a) : a).join(" ");
  // Cut the middle: a long install path must not hide the arguments that name the failing advisor.
  return line.length > 200 ? line.slice(0, 90) + "..." + line.slice(-107) : line;
};

function isChain(advisor: string[] | string[][]): advisor is string[][] {
  return Array.isArray(advisor[0]);
}

/**
 * The repo's configured question commands. A failed command still falls through (no memory answer, no advice), and
 * `onFailure` gets one line naming the command, the issue and why.
 */
export function questionCommands(
  { repo, advisor, advisorTimeoutMs, memorySearch }: RepoOrchestration, defaultSearch: QuestionDeps["searchMemory"],
  timeout = advisorTimeoutMs ?? DEFAULT_ADVISOR_TIMEOUT_MS,
  onFailure: (line: string) => void = line => console.error(line),
): Pick<QuestionDeps, "searchMemory" | "advise"> {
  const invoke = async (field: "advisor" | "memorySearch", argv: string[], question: string, issueUrl: string) => {
    const input = { question, repo, issueUrl, ...(field === "advisor" && { timeoutMs: timeout }) };
    const stdin = JSON.stringify(input) + "\n";
    const ran = field === "advisor" ? await runAdvisorCommand(argv, stdin, timeout) : await runCommand(argv, stdin, 10_000);
    if (ran.ok) return ran.stdout;
    onFailure(`${field} command failed for ${issueUrl}: ${shown(argv)}: ${ran.reason}`);
    return null;
  };
  return {
    searchMemory: memorySearch
      ? async (question, issueUrl) => matches(await invoke("memorySearch", memorySearch, question, issueUrl))
      : defaultSearch,
    ...(advisor && {
      advise: async (question: string, issueUrl: string) => {
        for (const argv of isChain(advisor) ? advisor : [advisor]) {
          const decision = await invoke("advisor", argv, question, issueUrl);
          if (decision) return { decision };
        }
        return null;
      },
    }),
  };
}
