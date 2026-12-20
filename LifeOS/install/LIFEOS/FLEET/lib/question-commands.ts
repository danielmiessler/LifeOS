import { execFile, type ExecFileException } from "node:child_process";
import type { QuestionDeps } from "./gates";
import type { RepoOrchestration } from "./orchestrate-config";

export type Ran = { ok: true; stdout: string | null } | { ok: false; reason: string; code?: number };

const firstLine = (text: string | undefined) => text?.split(/\r?\n/).map(l => l.trim()).find(Boolean)?.slice(0, 300);

/** Why a command failed, in one line: the spawn error code, the timeout, the exit code or signal, then its first stderr line. */
export function failureReason(error: ExecFileException | NodeJS.ErrnoException, stderr: string | undefined, timeout: number): string {
  const e = error as ExecFileException;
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

const shown = (argv: string[]) => argv.map(a => /[\s"']/.test(a) || !a ? JSON.stringify(a) : a).join(" ").slice(0, 200);

/**
 * The repo's configured question commands. A failed command still falls through (no memory answer, no advice), and
 * `onFailure` gets one line naming the command, the issue and why.
 */
export function questionCommands(
  { repo, advisor, memorySearch }: RepoOrchestration, defaultSearch: QuestionDeps["searchMemory"], timeout = 10_000,
  onFailure: (line: string) => void = line => console.error(line),
): Pick<QuestionDeps, "searchMemory" | "askJev"> {
  const invoke = async (field: "advisor" | "memorySearch", argv: string[], question: string, issueUrl: string) => {
    const ran = await runCommand(argv, JSON.stringify({ question, repo, issueUrl }) + "\n", timeout);
    if (ran.ok) return ran.stdout;
    onFailure(`${field} command failed for ${issueUrl}: ${shown(argv)}: ${ran.reason}`);
    return null;
  };
  return {
    searchMemory: memorySearch
      ? async (question, issueUrl) => matches(await invoke("memorySearch", memorySearch, question, issueUrl))
      : defaultSearch,
    ...(advisor && {
      askJev: async (question: string, issueUrl: string) => {
        const decision = await invoke("advisor", advisor, question, issueUrl);
        return decision ? { decision } : null;
      },
    }),
  };
}
