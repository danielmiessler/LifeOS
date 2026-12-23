#!/usr/bin/env bun
/**
 * @version 1.0.8.2
 * Worker.ts — hand one task to a codex worker in ONE call, with no Claude wrapper in between.
 *
 * The router must pass work through to completion: the Sol agent is a Claude wrapper whose only
 * job is to pass the brief to CodexProgress.ts. The wrapper is an LLM, so it wandered: it tried
 * the work itself, got refused by WorkerWrapperGuard, fought the heredoc shape, read the guard's
 * source, ran part of the task itself, and hit its 20-turn cap with the codex child's finished
 * result and its own findings never handed back. This tool is the wrapper's contract as code:
 * the same brief sections, the same helper, the same lane registry, and nothing to wander.
 *
 * Usage (run it as a background Bash call so a long codex run is never killed by the 10-minute foreground cap):
 *   bun ~/.claude/LIFEOS/TOOLS/Worker.ts <sol|astra|opus|sonnet|neon|carbon> --slug <run-slug> --cwd <absolute task dir> [--mode build|audit|ask] [--effort low|medium|high|xhigh] [--timeout-ms N] [--parent-run run_<uuid>] [--net local] [--host <fleet machine>|auto] <<'TASK'
 *
 * `--host` runs a Codex or Claude lane on a fleet machine. By default only the task folder travels.
 * `--worktree` uses a checkout on the machine for Claude runs. Replay records the host here.
 *
 * `--net local` (Agents ISA ISC-154) lets a codex lane's run start a server on this machine's loopback and
 * reach it, so a build can run the app and the tests it wrote; every address off the machine stays refused. Off unless
 * asked for: on macOS loopback is the whole machine's, so the run also reaches other local services. A run that needs
 * `ps`, or loopback of its own, goes to a Linux Fleet machine with `--host`.
 *
 * `--mode audit` (2026-10-12, when the OpenAI-eye lane moved to Sol) runs the child read-only and sends an open
 * question as the brief: exhaustive sweeps, security reads and second opinions. Build is the default.
 * `--mode ask` runs the child read-only and sends the question alone, with no worker brief
 * around it, so what comes back is the model's own answer and never a worker's deliverable.
 *   [the task: objective, paths, verification commands]
 *   TASK
 *
 * `--cwd` (1.3.0, 2026-10-04) is forwarded to CodexProgress.ts, which runs the codex child there. Without it the
 * child runs in this process's working directory, and the helper refuses that when it is the LifeOS install.
 *
 * Output: the helper's one JSON line (verdict, final_message, model, co_authored_by). The final
 * message also sits in MEMORY/WORK/<slug>/<name>-final.txt.
 *
 * Waiting (1.2.0, 2026-10-04): a background run re-invokes a main session when it finishes, but an agent
 * inside a Workflow is never re-invoked: the harness takes its answer as soon as it stops calling tools, so
 * the Sol wrappers in one project's lane wave handed back nothing and left their codex children orphaned.
 * The wait is a foreground call that fits under the 10-minute cap and is repeated until the run is over:
 *   bun ~/.claude/LIFEOS/TOOLS/Worker.ts wait <worker> --slug <run-slug> [--max-seconds 150]
 * It blocks until the run's result file appears (CodexProgress.ts writes it last, and removes the previous
 * run's at start) or max-seconds pass, then prints one JSON line:
 *   {state: "done"|"running"|"error"|"timeout", verdict?, final_message?, co_authored_by?, reason?, …}
 * Exit 0 done, 3 still running (call it again), 1 error or codex timeout, 2 bad arguments. It reads files
 * and process ids only: it never starts, signals or deletes anything.
 *
 * Status reads the run lock, record and result, probing the original box for detached runs.
 *   bun ~/.claude/LIFEOS/TOOLS/Worker.ts status <run-slug>
 * prints one JSON line {state: "running"|"finished"|"dead"|"none", pid, host, startedAt, lastEventAt, verdict?}. A caller
 * checks it before launching on a slug it may have used. A second launch for the same live worker and slug
 * exits 3 before reading stdin or writing files. Older bare-PID locks infer the local host and an approximate
 * start from the lock file's last-write time unless a run record is present. A shell redirect
 * (`> result.txt`) is opened by the shell before Worker.ts runs, so the refused launch has already truncated that file.
 *
 * Hand-back check (public issue #2747, @IvanLeontev-stack): the caller pipes a wrapper's hand-back to
 *   bun ~/.claude/LIFEOS/TOOLS/Worker.ts check-handback <worker> --slug <run-slug>
 * which compares its last JSON line with the run's result file and prints {ok, reason}. Exit 0 match, 1 not, 2 bad arguments.
 */

import main, { runFiles, slugDirFor } from "./CodexProgress";
import geminiMain from "./GeminiProgress";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { attribution } from "../../hooks/lib/run-attribution";
import { endMind, laneMind, recordMind, runState } from "../ROUTER/Minds";
import { WORKERS, EFFORTS, type Effort, type Runner } from "./lib/WorkerLanes"; export { WORKERS, EFFORTS, type Effort, type Runner };

/**
 * Luna and Terra were retired 2026-10-07 (HAI-4): the low and medium rungs are the in-session Haiku agent at its routed effort,
 * not codex workers. Asking this tool for one gets a pointer to the replacement, not "unknown worker".
 */
export const RETIRED_WORKERS: Record<string, string> = {
  luna: "Haiku at high effort (Agent subagent_type=general-purpose, model=haiku, effort=high)",
  terra: "Haiku (Agent subagent_type=general-purpose, model=haiku, effort=high)",
};

/** Resolves the worker argument, or throws: a retired name names its Haiku replacement, any other lists the valid workers. */
function workerFor(key: unknown, prefix = ""): (typeof WORKERS)[string] {
  const k = String(key ?? "").toLowerCase();
  const worker = WORKERS[k];
  if (worker) return worker;
  if (RETIRED_WORKERS[k]) throw new Error(`${prefix}${k} is retired (2026-10-07); use ${RETIRED_WORKERS[k]} instead. Worker.ts runs only: ${Object.keys(WORKERS).join(", ")}`);
  throw new Error(`${prefix}first argument must be one of: ${Object.keys(WORKERS).join(", ")}`);
}

/** The brief a build or audit worker gets — the SHARED:WORKER-CONTRACT sections, as code. In ask mode the question goes alone. Pure. */
export function buildBrief(task: string, worker = "sol", mode: Mode = "build", worktree = false): string {
  if (mode === "ask") return `${task.trim()}\n`;
  // Every audit, on any lab's lane, is a review: verdict first, claims tied to evidence, no builder lines (Agents ISA F15;
  // the codex lanes since 2026-12-09, Harness model usage ISA ISC-13, after Sol audits came back with a "files changed" report).
  if (mode === "audit") return reviewBrief(task);
  if (WORKERS[worker.toLowerCase()]?.runner === "gemini") return googleBuildBrief(task);
  return [
    "# Worker task",
    "",
    // Every codex builder executes a decided approach, Astra too since it took the exact-spec builds (Router ISA F48, 2026-12-13).
    ...[
          "## How to read this",
          "You are executing a decision that is already made. The approach below was chosen by the caller; follow it rather than re-deciding it, and do not redesign, re-scope or improve on it.",
          "If you hit a choice this brief does not settle and the answer would change the result, stop and return `{\"verdict\":\"needs-judgment\",\"question\":\"<the one open choice>\"}` with what you completed so far. Guessing is the failure; asking is free.",
          "",
        ],
    "## Constraints",
    worktree ? "- Use the repository's own package manager and scripts." : "- TypeScript over anything else; bun/bunx, never npm/npx.",
    "- Edit only inside the current directory. Do not stage, commit, push, deploy, or touch .env, secrets, or credentials.",
    ...(worktree ?["- Fleet prepared the repository toolchain and installed dependencies. Use the existing dependencies and repository check commands. Do not reinstall packages or modify dependency trees. Use the temporary directory for writable tool caches. Report any missing prerequisite."] : []),
    "- No placeholder content, no TODO/FIXME left behind, no dead code.",
    "- No hardcoded home paths; use relative paths or environment variables.",
    "- Bulk data (logs, exports, corpora, large query results) is filtered and reduced in code; only the reduced result enters the model context.",
    "",
    // The contract in Sol.md names four sections; the 1.0.0 brief emitted two and
    // dropped Objective and Verification — the two that carry the caller's thinking. Restored as
    // instructions over the task below, since the task itself is what the caller wrote.
    "## Objective",
    "The task below, restated in your own words before you start. If you cannot restate it, you do not have enough to execute: say so instead of guessing.",
    "",
    "## Verification",
    "Run the exact commands the task names and report their real output. If it names none, say what you did to convince yourself it worked.",
    "",
    "## Deliverable",
    "Return: files changed (path + one line each), the verification commands you ran with their actual output, any findings the task asked for, and anything left undone with the reason. \"Should work\" is a failure condition.",
    "",
    "---",
    "",
    task.trim(),
    "",
  ].join("\n");
}

/** The constraints every Google build carries, word for word the codex worker's. Pure. */
const BUILD_CONSTRAINTS = [
  "## Constraints",
  "- TypeScript over anything else; bun/bunx, never npm/npx.",
  "- Edit only inside the current directory. Do not stage, commit, push, deploy, or touch .env, secrets, or credentials.",
  "- No placeholder content, no TODO/FIXME left behind, no dead code.",
  "- No hardcoded home paths; use relative paths or environment variables.",
  "- Bulk data (logs, exports, corpora, large query results) is filtered and reduced in code; only the reduced result enters the model context.",
];

/**
 * A read-only review by another lab's model: independent judgment wanted, premise first, unasked findings welcome, and
 * what counts as finished stated, as both vendors' prompting guides ask (Agents ISA ISC-138; Harness model usage ISA
 * ISC-13 for the codex lanes). Pure.
 */
export function reviewBrief(task: string): string {
  return [
    "# Review",
    "",
    "This is a read-only review by a model that did not do the work below. Your independent judgment is what is wanted: an objection to the task's framing, a problem it did not ask about, or a better question than the one it asks is as welcome as an answer to it.",
    "",
    "## Boundaries",
    "- Change nothing: no file edits, no git writes, no installs. Do not open .env files, credential stores or secrets.",
    "- Bulk data (logs, exports, large query results) is filtered and reduced in code; only the reduced result enters your context.",
    "",
    "## Done",
    "- The report opens with a verdict (pass, concerns or fail) and your main conclusion. Where you think the task's premise or approach is wrong, that comes first, with the evidence and what you would do instead.",
    "- The task's question is answered from the files themselves, each claim tied to a path and line, or to a command and what it printed.",
    "- Finished means every question the task asks has an answer resting on that evidence; where the task names something to cover in full, every instance of it is covered.",
    "- Anything you found that the task did not ask about is reported too, ranked with the rest by how much it matters.",
    "- A claim you could not check is marked unchecked, with what would check it. A command that would not run is named once, with its error.",
    "- The report ends with what you checked and what you did not.",
    "",
    "---",
    "",
    task.trim(),
    "",
  ].join("\n");
}

/** The review brief's name from before it served every lab's lane; kept for its callers and tests. */
export const googleReviewBrief = reviewBrief;

/** A Google build: outcome and boundaries fixed, the approach open, disagreement and unasked findings reported (Agents ISA ISC-139). Pure. */
export function googleBuildBrief(task: string): string {
  return [
    "# Worker task",
    "",
    "## How to read this",
    "The outcome and the boundaries below are fixed; how you reach the outcome is yours wherever the task leaves it open. Where you think the task's own approach is wrong or a better one exists, say so at the top of your report. Build what the task asks unless building it would break something the task does not mention; then stop and return `{\"verdict\":\"needs-judgment\",\"question\":\"<the one open choice>\",\"recommendation\":\"<what you would do and why>\"}` with what you completed so far.",
    "",
    ...BUILD_CONSTRAINTS,
    "",
    "## Done",
    "- The task's outcome holds, shown by the commands the task names with their real output; where it names none, by a check of your own that you ran.",
    "- The report lists files changed (path and one line each), the commands run with their actual output, anything left undone with the reason, and anything you noticed that the task did not ask about. \"Should work\" is a failure.",
    "- A task you cannot carry out as written comes back as `{\"verdict\":\"needs-info\",\"reason\":\"…\"}` instead of a guess.",
    "",
    "---",
    "",
    task.trim(),
    "",
  ].join("\n");
}

const PARENT_RUN_ID = /^run_[0-9a-f-]{36}$/;

/**
 * The run id a spawned child names as its parent (EventLogger reads it from LIFEOS_PARENT_RUN_ID).
 * An explicit `--parent-run` wins; else the latest run of the invoking session (the run-state EventLogger writes, found
 * through CLAUDE_SESSION_ID or CLAUDE_CODE_SESSION_ID); else null, and nothing is guessed. A malformed explicit value throws.
 */
export function parentRunId(explicit?: string | null, env: NodeJS.ProcessEnv = process.env, runStateDir?: string): string | null {
  if (explicit) {
    if (!PARENT_RUN_ID.test(explicit)) throw new Error("--parent-run must be a run id (run_<uuid>)");
    return explicit;
  }
  return attribution(env.CLAUDE_SESSION_ID || env.CLAUDE_CODE_SESSION_ID, { runStateDir }).run_id;
}

/** Sets LIFEOS_PARENT_RUN_ID in `env` (default: this process, which the codex child inherits) when a parent run is known. Returns it. */
export function applyParentRun(explicit?: string | null, env: NodeJS.ProcessEnv = process.env, runStateDir?: string): string | null {
  const parent = parentRunId(explicit, env, runStateDir);
  if (parent) env.LIFEOS_PARENT_RUN_ID = parent;
  return parent;
}

export type Mode = "build" | "audit" | "ask";
export type WorkerArgs = { worker: (typeof WORKERS)[string]; slug: string; timeoutMs: number; effort: Effort; parentRun: string | null; cwd: string | null; mode: Mode; host: string | null; worktree?: boolean; oomRetry?: boolean; verifyVite?: string; verifyReverse?: string; checkBase?: string; broker?: string; net: "off" | "local"; style?: string; schema?: string };

/** Parse `<worker> --slug S [--cwd DIR] [--effort E] [--timeout-ms N] [--parent-run RUN_ID]`. Throws on anything else. Pure. */
export function parseWorkerArgs(argv: string[]): WorkerArgs {
  const [key, ...rest] = argv;
  const worker = workerFor(key);
  let slug = "", timeoutMs = worker.timeoutMs, effort: Effort = worker.effort, parentRun: string | null = null, cwd: string | null = null, mode: Mode = "build", host: string | null = null, net: "off" | "local" = "off", style: string | undefined, schema: string | undefined;
  let worktree = false, oomRetry = false, broker: string | undefined, verifyVite: string | undefined, verifyReverse: string | undefined, checkBase: string | undefined;
  for (let i = 0; i < rest.length; i += 2) {
    if (rest[i] === "--oom-retry") { oomRetry = true; i -= 1; continue; }
    if (rest[i] === "--worktree") { worktree = true; i -= 1; continue; } // takes no value
    const [flag, value] = [rest[i], rest[i + 1]];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    if (flag === "--slug") slug = value;
    else if (flag === "--timeout-ms") timeoutMs = Number(value);
    else if (flag === "--cwd") { if (!value) throw new Error("--cwd must not be empty"); cwd = value; } // CodexProgress.ts checks it is an absolute, existing directory
    else if (flag === "--parent-run") { if (!PARENT_RUN_ID.test(value)) throw new Error("--parent-run must be a run id (run_<uuid>)"); parentRun = value; }
    else if (flag === "--host") { if (!/^[a-z0-9-]+$/.test(value)) throw new Error("--host must be a Fleet machine name or auto"); host = value; }
    else if (flag === "--mode") { if (value !== "build" && value !== "audit" && value !== "ask") throw new Error("--mode must be build, audit or ask"); mode = value; }
    else if (flag === "--verify-reverse") verifyReverse = value;
    else if (flag === "--verify-vite") verifyVite = value;
    else if (flag === "--check-base") checkBase = value;
    else if (flag === "--net") { if (value !== "off" && value !== "local") throw new Error("--net must be off or local"); net = value; }
    else if (flag === "--broker") { if (!/^[a-z-]+(,[a-z-]+)*$/.test(value)) throw new Error("--broker takes a comma list of provider ids"); broker = value; }
    else if (flag === "--style") style = value; // an answer style for an ask (Ask.ts ASK_STYLE), kept apart from the question
    else if (flag === "--schema") schema = value; // a JSON Schema file the final answer must follow (Harness model usage ISA ISC-20)
    else if (flag === "--effort") { if (!(EFFORTS as readonly string[]).includes(value)) throw new Error(`--effort must be one of: ${EFFORTS.join(", ")}`); effort = value as Effort; }
    else throw new Error(`unknown flag ${flag}`);
  }
  if (!slug) throw new Error("--slug is required");
  if (effort === "low" && worker.runner !== "gemini") throw new Error("--effort low runs only on a Gemini lane; a codex worker takes medium, high or xhigh");
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new Error("--timeout-ms must be a positive integer");
  // Fleet ISA F11: the Google lanes stay here, because their API key is a secret no fleet machine holds.
  if (host !== null && worker.runner === "gemini") throw new Error(`--host runs only the codex and Claude lanes; ${worker.lane} stays on this machine, since its API key never goes to a fleet machine`);
  if (host === null && worker.runner === "claude") throw new Error(`${worker.lane} runs only on a fleet machine: pass --host <machine|auto> (Claude Code is never started nested here)`);
  if (host !== null && cwd === null) throw new Error("--host needs --cwd: only a named task folder travels");
  if (net === "local" && worker.runner !== "codex") throw new Error(`--net local goes only with the codex lanes (sol, astra); ${worker.lane} keeps its own sandbox`);
  if (style !== undefined && (worker.runner !== "gemini" || mode !== "ask")) throw new Error("--style goes only with --mode ask on a Google lane");
  if (schema !== undefined) {
    if (worker.runner === "claude") throw new Error("--schema goes with the codex and Google lanes");
    if (!schema.startsWith("/")) throw new Error("--schema must be an absolute path to a JSON Schema file");
    let parsedSchema: unknown;
    try { parsedSchema = JSON.parse(readFileSync(schema, "utf8")); } catch (e) { throw new Error(`--schema could not be read as JSON: ${e instanceof Error ? e.message : String(e)}`); }
    if (!parsedSchema || typeof parsedSchema !== "object" || Array.isArray(parsedSchema)) throw new Error("--schema must hold a JSON Schema object");
  }
  if (oomRetry && (!worktree || mode !== "build")) throw new Error("--oom-retry needs a worktree build");
  if (worktree && host === null) throw new Error("--worktree needs --host: it runs in a fleet machine's own checkout");
  if (verifyReverse !== undefined && (!/^[a-f0-9]{40}$/.test(verifyReverse) || !verifyVite)) throw new Error("--verify-reverse needs a merge SHA and a verification run");
  if (checkBase !== undefined && (!/^[a-f0-9]{40}$/.test(checkBase) || !worktree || mode !== "build")) throw new Error("--check-base needs a commit SHA and a worktree build");
  if (verifyVite !== undefined && (!worktree || mode !== "ask" || worker.runner !== "claude")) throw new Error("--verify-vite needs a Claude --worktree --mode ask run");
  if (broker !== undefined && (host === null || worker.runner !== "claude")) throw new Error("--broker goes only with --host on a Claude lane (opus, sonnet)");
  return { worker, slug, timeoutMs, effort, parentRun, cwd, mode, host, net, ...(worktree ? { worktree } : {}), ...(oomRetry && { oomRetry }), ...(verifyReverse && { verifyReverse }), ...(checkBase && { checkBase }), ...(verifyVite !== undefined ? { verifyVite } : {}), ...(broker !== undefined ? { broker } : {}), ...(style !== undefined ? { style } : {}), ...(schema !== undefined ? { schema } : {}) };
}

/**
 * Fleet ISA ISC-1543, widened by ISC-1545 (fleet first, whatever the load): a codex lane given a --cwd outside the
 * private trees and no --host goes to --host auto when a machine qualifies right then. Returns the line to say, or null to run here as asked. Pure given
 * its readers, which are injected so the rule is testable.
 */
export function busyAutoHost(parsed: Pick<WorkerArgs, "host" | "cwd"> & { worker: { runner: string } }, o: { busy?: () => boolean; privateWhy: (cwd: string) => string | null; pick: () => { ok: true; why: string } | { ok: false; reason: string } }): string | null {
  if (parsed.host !== null || parsed.cwd === null || parsed.worker.runner !== "codex") return null;
  try {
    if (o.privateWhy(parsed.cwd) !== null) return null;
    const p = o.pick();
    return p.ok ? `Worker.ts: the run goes to the fleet (--host auto: ${p.why}).` : null;
  } catch { return null; }
}

/** The helper argv for one parsed launch (CodexProgress.ts or GeminiProgress.ts by the worker's runner), with `--cwd` exactly as given. Pure. */
export function helperArgs(parsed: WorkerArgs, task: string): string[] {
  const { worker, slug, timeoutMs, effort, cwd, mode, host } = parsed;
  return [
    "--slug", slug, ...(cwd !== null ? ["--cwd", cwd] : []), "--agent", worker.name,
    ...(worker.runner === "claude" ? ["--runner", "claude", "--model", worker.lane] : ["--lane", worker.lane]),
    "--reasoning-effort", effort, "--sandbox", mode === "build" ? "workspace-write" : "read-only",
    ...(worker.runner === "codex" ? ["--codex-home", "isolated"] : []),
    ...(host !== null ? ["--host", host] : []),
    ...(parsed.oomRetry ? ["--oom-retry"] : []),
    ...(parsed.worktree ? ["--worktree"] : []),
    ...(parsed.verifyReverse ? ["--verify-reverse", parsed.verifyReverse] : []),
    ...(parsed.checkBase ? ["--check-base", parsed.checkBase] : []),
    ...(parsed.verifyVite !== undefined ? ["--verify-vite", parsed.verifyVite] : []),
    ...(parsed.broker !== undefined ? ["--broker", parsed.broker] : []),
    ...(parsed.net === "local" ? ["--net", "local"] : []),
    ...(worker.runner === "gemini" && mode === "ask" ? ["--framing", "none"] : []), // GeminiProgress otherwise adds a worker line after the prompt
    ...(parsed.style !== undefined ? ["--style", parsed.style] : []),
    ...(parsed.schema !== undefined ? ["--output-schema", parsed.schema] : []),
    "--timeout-ms", String(timeoutMs), "--prompt", buildBrief(task, worker.lane, mode, parsed.worktree === true), // the runner adds the agent card (StartupContext withAgentCard)
  ];
}

/** The longest single wait: under the harness's 10-minute foreground cap with room for startup and the report line. */
export const WAIT_MAX_SECONDS = 590;
// The default stays under the client's 180 s move of a subagent's foreground Bash call to the background, which would
// strand the wait; the agents loop on `running`, so a shorter wait only adds turns (public issue #2824, @Luo0oo).
export const WAIT_DEFAULT_SECONDS = 150;
const SLUG_RE = /^[A-Za-z0-9._-]+$/; // the charset CodexProgress.ts enforces, since the slug is a directory name
const validSlug = (slug: string) => SLUG_RE.test(slug) && slug !== "." && slug !== "..";

export type WaitArgs = { worker: (typeof WORKERS)[string]; slug: string; maxSeconds: number };

/** Parse `wait <worker> --slug S [--max-seconds N]` (argv after `wait`). Throws on anything else. Pure. */
export function parseWaitArgs(argv: string[]): WaitArgs {
  const [key, ...rest] = argv;
  const worker = workerFor(key, "wait: ");
  let slug = "", maxSeconds = WAIT_DEFAULT_SECONDS;
  for (let i = 0; i < rest.length; i += 2) {
    const [flag, value] = [rest[i], rest[i + 1]];
    if (value === undefined) throw new Error(`wait: ${flag} needs a value`);
    if (flag === "--slug") slug = value;
    else if (flag === "--max-seconds") maxSeconds = Number(value);
    else throw new Error(`wait: unknown flag ${flag}`);
  }
  if (!slug) throw new Error("wait: --slug is required");
  if (!validSlug(slug)) throw new Error("wait: --slug must contain only letters, numbers, dot, underscore, or hyphen");
  if (!Number.isInteger(maxSeconds) || maxSeconds < 1 || maxSeconds > WAIT_MAX_SECONDS) throw new Error(`wait: --max-seconds must be an integer from 1 to ${WAIT_MAX_SECONDS}`);
  return { worker, slug, maxSeconds };
}

export type WaitState = "done" | "running" | "error" | "timeout";
export type WaitReport = {
  state: WaitState; worker: string; slug: string; waited_seconds: number;
  verdict?: string; final_message?: string; co_authored_by?: string; final_file?: string; events_file?: string; reason?: string;
  /** the answer is what a run had found when it reached its time limit (Agents ISA F18) */
  partial?: boolean;
  checks_status?: string; checks?: unknown[];
};

/** What one look at a run's files shows: its result, a live helper, nothing alive, or a result that is not a run result. */
export type RunLook =
  | { kind: "result"; result: Record<string, unknown> }
  | { kind: "alive"; pid: number }
  | { kind: "absent"; why: string }
  | { kind: "corrupt"; why: string };

/** Whether a pid is a live bun process (the helper runs under bun, as CodexProgress.ts or through Worker.ts). */
export function helperAlive(pid: number): boolean {
  try { process.kill(pid, 0); } catch (error: unknown) { if ((error as NodeJS.ErrnoException).code !== "EPERM") return false; }
  try {
    // A recycled pid that now belongs to something else must not hold the wait open for its whole budget.
    return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 }).toLowerCase().includes("bun");
  } catch {
    return false; // ps exits non-zero when the pid is gone between the two checks
  }
}

/** One read-only look at an agent's run under `slugDir`. `alive` is injectable for tests. */
export function inspectRun(slugDir: string, workerName: string, alive: (pid: number) => boolean = helperAlive): RunLook {
  const files = runFiles(slugDir, workerName);
  if (existsSync(files.resultFile)) {
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(files.resultFile, "utf8")); } catch (error: unknown) {
      return { kind: "corrupt", why: `${files.resultFile} is not JSON: ${String(error)}` };
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || typeof (parsed as Record<string, unknown>).verdict !== "string") {
      return { kind: "corrupt", why: `${files.resultFile} carries no verdict` };
    }
    return { kind: "result", result: parsed as Record<string, unknown> };
  }
  if (!existsSync(files.pidFile)) return { kind: "absent", why: `no result and no pid file for ${workerName} under ${slugDir}` };
  let wrapperPid: unknown;
  try { wrapperPid = (JSON.parse(readFileSync(files.pidFile, "utf8")) as { wrapperPid?: unknown }).wrapperPid; } catch (error: unknown) {
    return { kind: "absent", why: `${files.pidFile} is unreadable: ${String(error)}` };
  }
  if (typeof wrapperPid !== "number" || !Number.isInteger(wrapperPid) || wrapperPid <= 0) return { kind: "absent", why: `${files.pidFile} names no helper pid` };
  return alive(wrapperPid) ? { kind: "alive", pid: wrapperPid } : { kind: "absent", why: `helper pid ${wrapperPid} is gone and left no result` };
}

/** The report for a finished run, from the helper's own result line. Pure. */
export function reportFromResult(result: Record<string, unknown>, base: Pick<WaitReport, "worker" | "slug" | "waited_seconds">): WaitReport {
  const verdict = String(result.verdict);
  const state: WaitState = verdict === "success" ? "done" : verdict === "timeout" ? "timeout" : "error";
  const text = (k: string) => (typeof result[k] === "string" ? (result[k] as string) : undefined);
  const report: WaitReport = { state, ...base, verdict };
  for (const [key, value] of [["final_message", text("final_message")], ["co_authored_by", text("co_authored_by")], ["final_file", text("final_file")], ["events_file", text("events_file")], ["reason", text("reason")]] as const) {
    if (value !== undefined) report[key] = value;
  }
  // Agents ISA F18: an answer handed back at the time limit is marked, so no reader takes it for a finished one.
  if (result.partial === true) report.partial = true;
  // A successful agent can still have failed checks, so the wait report carries them.
  if (typeof result.checks_status === "string") report.checks_status = result.checks_status;
  if (Array.isArray(result.checks)) report.checks = result.checks;
  if (state !== "done" && !report.reason) report.reason = `the helper's verdict was ${verdict}`;
  return report;
}

export type WaitOptions = {
  slugDir: string; worker: string; slug: string; maxSeconds: number;
  /** Delay between looks. */
  pollMs?: number;
  /** How long nothing may be alive with no result before the run is called dead: covers the helper's own startup and its last second of bookkeeping. */
  graceMs?: number;
  /** Pause before the first look, so a helper started a moment ago has removed the previous run's result. */
  settleMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  alive?: (pid: number) => boolean;
};

/** Blocks until the run is over or `maxSeconds` pass. Reads only; bounded by maxSeconds. */
export async function waitForRun(o: WaitOptions): Promise<WaitReport> {
  const now = o.now ?? Date.now, sleep = o.sleep ?? ((ms: number) => Bun.sleep(ms));
  const pollMs = o.pollMs ?? 2000, graceMs = o.graceMs ?? 60_000, budgetMs = o.maxSeconds * 1000;
  const start = now();
  const base = () => ({ worker: o.worker, slug: o.slug, waited_seconds: Math.round((now() - start) / 1000) });
  await sleep(o.settleMs ?? 1500);
  let absentSince: number | null = null;
  for (;;) {
    const look = inspectRun(o.slugDir, o.worker, o.alive);
    if (look.kind === "result") return reportFromResult(look.result, base());
    if (look.kind === "corrupt") return { state: "error", ...base(), reason: look.why };
    if (look.kind === "alive") absentSince = null;
    else {
      absentSince ??= now();
      if (now() - absentSince >= graceMs) {
        return { state: "error", ...base(), reason: `${look.why}. The helper never started on this slug, refused the brief, or died without finishing; its own output (the background Bash result) says which.` };
      }
    }
    const left = budgetMs - (now() - start);
    if (left <= 0) return { state: "running", ...base(), reason: "still running; call the same wait again" };
    await sleep(Math.min(pollMs, left));
  }
}

/** Exit code for a wait report: 0 done, 3 still running, 1 error or codex timeout. */
export function waitExitCode(state: WaitState): number {
  return state === "done" ? 0 : state === "running" ? 3 : 1;
}

/** The verdicts a wrapper may hand back on its own when no helper ran: they claim no work by the codex child. */
export const NO_RUN_VERDICTS = ["unavailable", "needs-info", "skipped"];

/**
 * Whether a wrapper's hand-back ends with what the helper wrote: its last JSON line must carry the result file's
 * verdict, final_message and co_authored_by exactly (the `wait` done line or the helper's own stdout line), or, when
 * no result exists, one of NO_RUN_VERDICTS. A wrapper that read files and answered itself has no such line to copy.
 * Pure. public issue #2747, @IvanLeontev-stack
 */
export function checkHandback(handback: string, look: RunLook): { ok: boolean; reason: string } {
  const lines = handback.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^`{3,}\w*$/.test(l));
  let line: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(lines.at(-1) ?? "");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || typeof (parsed as Record<string, unknown>).verdict !== "string") throw new Error("no verdict");
    line = parsed as Record<string, unknown>;
  } catch {
    return { ok: false, reason: "the hand-back does not end with a JSON line carrying a verdict" };
  }
  const verdict = line.verdict as string;
  if (look.kind === "alive") return { ok: false, reason: `the helper (pid ${look.pid}) is still running; nothing it wrote can be handed back yet` };
  if (look.kind === "corrupt") return { ok: false, reason: look.why };
  if (look.kind === "absent") {
    return NO_RUN_VERDICTS.includes(verdict)
      ? { ok: true, reason: `no helper result on this slug, and the hand-back claims no run (${verdict})` }
      : { ok: false, reason: `no helper result on this slug, yet the hand-back claims verdict ${verdict}` };
  }
  const result = look.result;
  if (verdict !== result.verdict) return { ok: false, reason: `the hand-back's verdict ${verdict} is not the helper's ${String(result.verdict)}` };
  for (const key of ["final_message", "co_authored_by", "model"]) {
    if (typeof result[key] !== "string") continue;
    if (key === "model" && line[key] === undefined) continue; // the wait's done line carries no model
    if (line[key] !== result[key]) return { ok: false, reason: `the hand-back's ${key} is not what the helper wrote` };
  }
  // Agents ISA F18: an answer the run gave at its time limit is handed back marked as such, never as a finished one.
  if (result.partial === true && line.partial !== true) return { ok: false, reason: "the helper's answer is what the run had found at its time limit, and the hand-back does not mark it partial" };
  return { ok: true, reason: "the hand-back ends with the helper's own line" };
}

export type SlugState = "running" | "finished" | "dead" | "none";
/** `needs`: the command that collects a run that finished on its box but was never handed back. `approximate`: startedAt came from a legacy lock file's mtime. */
export type SlugStatus = { state: SlugState; pid: number | null; host: string | null; startedAt: string | null; lastEventAt: string | null; verdict?: string; needs?: string; approximate?: true };

/** One agent's run under `slugDir`, from its run lock, run record and result file. Reads only. */
export async function agentStatus(slugDir: string, agent: string): Promise<SlugStatus> {
  const { agentRun, runLockHolder } = await import("../FLEET/lib/run-record");
  const holder = runLockHolder(slugDir, agent), record = agentRun(slugDir, agent), events = runFiles(slugDir, agent).eventsFile;
  const status = {
    pid: holder?.pid ?? null, host: record?.host ?? holder?.host ?? null,
    startedAt: record ? new Date(record.startMs).toISOString() : holder?.startedAt ?? null,
    lastEventAt: existsSync(events) ? statSync(events).mtime.toISOString() : null,
  };
  if (holder) return { state: "running", ...status, ...(!record && holder.approximate ? { approximate: true as const } : {}) };
  if (record?.published) return { state: "finished", ...status, verdict: record.published.verdict };
  const look = inspectRun(slugDir, agent, () => false);
  if (look.kind === "result") return { state: "finished", ...status, verdict: String(look.result.verdict) };
  if (!record) return { state: "dead", ...status };
  const { onBox } = await import("../FLEET/lib/live-worker");
  const state = await onBox(record);
  if (state === "finished") return { state, ...status, needs: `fleet reattach ${record.runId}` };
  if (state === "running") return { state, ...status };
  const { STAGING_LIMIT_MS } = await import("../FLEET/lib/worker");
  const active = Math.max(record.startMs, status.lastEventAt ? Date.parse(status.lastEventAt) : 0);
  return { state: state === "staging" && Date.now() - active <= STAGING_LIMIT_MS ? "running" : "dead", ...status };
}

/** The id of this agent's run on the slug when status calls it dead, which the launch sets aside instead of refusing. */
export async function deadRun(slugDir: string, agent: string): Promise<string | undefined> {
  const { agentRun } = await import("../FLEET/lib/run-record");
  const record = agentRun(slugDir, agent);
  if (record && (await agentStatus(slugDir, agent)).state === "dead") return record.runId;
}

/** `status <slug>`: the run going on the slug, else its most recently active one. Reads only. */
export async function slugStatus(slugDir: string): Promise<SlugStatus> {
  const { lockedAgents } = await import("../FLEET/lib/run-record");
  const runs = await Promise.all(lockedAgents(slugDir).map((agent) => agentStatus(slugDir, agent)));
  return runs.find((s) => s.state === "running")
    ?? runs.sort((a, b) => (b.lastEventAt ?? "").localeCompare(a.lastEventAt ?? ""))[0]
    ?? { state: "none", pid: null, host: null, startedAt: null, lastEventAt: null };
}

/** Refuse before reading the brief or touching output shared by local and remote launches. */
export async function launchRefusal(slugDir: string, worker: string, slug: string): Promise<string | null> {
  const s = await agentStatus(slugDir, worker);
  if (s.state !== "running") return null;
  const started = s.startedAt ? `${s.startedAt}${s.approximate ? " (approximate)" : ""}` : "unknown";
  return `Worker.ts: ${worker} on ${slug} is already running (pid ${s.pid ?? "unknown"}, host ${s.host ?? "unknown"}, started ${started}); nothing was started or written. Check \`Worker.ts status ${slug}\` before launching again.`;
}

if (import.meta.main && process.argv[2] === "status") {
  const slug = process.argv[3] ?? "";
  if (process.argv.length !== 4 || !validSlug(slug)) {
    console.error("Worker.ts: usage: status <run-slug> (letters, numbers, dot, underscore, hyphen)");
    process.exit(2);
  }
  try {
    console.log(JSON.stringify(await slugStatus(slugDirFor(slug))));
  } catch (e) {
    console.error(`Worker.ts: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
} else if (import.meta.main && process.argv[2] === "check-handback") {
  // `check-handback <worker> --slug S` with the hand-back on stdin. Exit 0 it matches, 1 it does not, 2 bad arguments.
  let out: { ok: boolean; reason: string };
  try {
    const { worker, slug } = parseWaitArgs(process.argv.slice(3));
    out = checkHandback(await Bun.stdin.text(), inspectRun(slugDirFor(slug), worker.name));
  } catch (e) {
    process.stdout.write(`${JSON.stringify({ ok: false, reason: e instanceof Error ? e.message : String(e) })}\n`);
    process.exit(2);
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
  process.exit(out.ok ? 0 : 1);
} else if (import.meta.main && process.argv[2] === "wait") {
  let report: WaitReport;
  try {
    const { worker, slug, maxSeconds } = parseWaitArgs(process.argv.slice(3));
    report = await waitForRun({ slugDir: slugDirFor(slug), worker: worker.name, slug, maxSeconds });
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    console.error(`Worker.ts: ${reason}`);
    process.stdout.write(`${JSON.stringify({ state: "error", reason })}\n`);
    process.exit(2);
  }
  process.stdout.write(`${JSON.stringify(report)}\n`);
  process.exit(waitExitCode(report.state));
} else if (import.meta.main) {
  try {
    const asked = parseWorkerArgs(process.argv.slice(2));
    const { slug } = asked;
    // Before anything else: a second launch would clear the live run's result files and could start a duplicate.
    const refusal = validSlug(slug) ? await launchRefusal(slugDirFor(slug), asked.worker.name, slug) : null;
    if (refusal) {
      console.error(refusal);
      process.exit(3);
    }
    const busyLine = busyAutoHost(asked, {
      privateWhy: (cwd) => (require("../FLEET/lib/worker") as typeof import("../FLEET/lib/worker")).privateTreeRefusal(cwd),
      pick: () => (require("../FLEET/lib/worker") as typeof import("../FLEET/lib/worker")).pickWorkerHost("auto", { runner: "codex" }),
    });
    if (busyLine) console.error(busyLine);
    const parsed = busyLine ? { ...asked, host: "auto" } : asked;
    const { parentRun } = parsed;
    const task = await Bun.stdin.text();
    if (!task.trim()) throw new Error("the task arrives on stdin (quoted heredoc); it was empty");
    applyParentRun(parentRun); // the codex child inherits LIFEOS_PARENT_RUN_ID, so a run it logs names this one as its parent
    // Router ISA F46 (R433): the SESSION line's minds chip. A lane run is recorded running when it starts and ok or failed when it
    // ends, from the helper's own result file; no session, or a lane that is not a second mind, records nothing. Display only.
    const session = process.env.CLAUDE_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID;
    const mind = session ? laneMind(parsed.worker.lane) : null;
    const startedMs = Date.now();
    let ended: "ok" | "failed" = "failed";
    let noted = !(session && mind);
    // Also on exit: a runner that stops itself calls process.exit, which skips everything after the await.
    const finish = (): void => { if (noted) return; noted = true; try { endMind(session!, mind!, ended, undefined, process.pid); } catch { /* the chip is display only */ } };
    if (!noted) { try { recordMind(session!, mind!, "running", undefined, process.pid); } catch { /* the chip is display only */ } process.on("exit", finish); }
    const dead = parsed.worker.runner !== "gemini" && validSlug(slug) ? await deadRun(slugDirFor(slug), parsed.worker.name) : undefined;
    const code = await (parsed.worker.runner === "gemini" ? geminiMain(helperArgs(parsed, task)) : main(helperArgs(parsed, task), undefined, dead));
    if (!noted) try {
      // Only this run's own result counts: a regular file written since the run began, never a pipe and never an older run's file on a reused slug.
      const st = lstatSync(runFiles(slugDirFor(parsed.slug), parsed.worker.name).resultFile);
      if (st.isFile() && st.mtimeMs >= startedMs) {
        const look = inspectRun(slugDirFor(parsed.slug), parsed.worker.name);
        if (look.kind === "result") ended = runState(look.result.verdict, look.result.final_message);
      }
    } catch { /* no result file: the run failed */ }
    finish();
    process.exit(code);
  } catch (e) {
    console.error(`Worker.ts: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(2);
  }
}
