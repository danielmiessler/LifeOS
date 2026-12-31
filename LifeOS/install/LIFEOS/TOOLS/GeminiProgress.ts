#!/usr/bin/env bun
/**
 * @version 1.0.3.4
 * GeminiProgress.ts — supervised Gemini CLI (`gemini -p`) run for the Google worker lanes (Neon, Carbon).
 *
 * The Google counterpart of CodexProgress.ts, with the same result contract, so `Worker.ts wait` and
 * `Worker.ts check-handback` read a Gemini run exactly as they read a codex run. Under MEMORY/WORK/<slug>/:
 *   <agent>-events.jsonl  the CLI's stderr and its final JSON, one line each
 *   <agent>-final.txt     the model's final message
 *   <agent>-codex.pid     {wrapperPid, childPid} while the run is alive (the name Worker.ts wait reads)
 *   <agent>-result.json   the one result line, written last
 *
 * How the child runs:
 * - API-key authentication uses a scratch GEMINI_CLI_HOME. Keeping it separate prevents a worker from loading
 *   the interactive account's settings, hooks, or context.
 * - The child env is an allowlist: the key it needs and the basics, never the rest of the LifeOS secrets.
 * - Every API-key run (build, audit, ask) runs inside macOS Seatbelt applied by this process: `sandbox-exec` wraps the CLI
 *   (askLaunch) before it reads a file in the task directory. The CLI applies its own sandbox after loading
 *   workspace settings and relaunches through a shell. Apply Seatbelt before either can happen.
 *   The profile is ours, lib/gemini-worker.sb: Google's permissive-open (writes confined to the task directory, the
 *   include directories and the run's temp dirs) plus a deny on every credential store, because permissive-open reads the
 *   whole disk but .env and the network has to stay open for the CLI's own API calls. Measured: under permissive-open the
 *   gh token, codex auth and ssh config opened; under ours all three, and .env, are refused. Build runs
 *   `--approval-mode yolo` inside it; audit runs `--approval-mode plan`, the read-only mode, under the read-only profile.
 * - An ask run (`--sandbox read-only --framing none`, from Worker.ts --mode ask) keeps shell access for read operations
 *   such as `git show`. It uses `--approval-mode yolo` with a Seatbelt profile that forbids writes anywhere in the task
 *   directory. CLI plan mode disables shell access and loads its own planning workflow prompt.
 * - The CLI's default thinking level is HIGH, and Neon at high can spend its whole output budget thinking and
 *   answer nothing; the run's effort is written into the scratch settings as a thinkingLevel override per model.
 *
 * A run on the plan that reaches its time limit is not thrown away (Agents ISA F18): the helper stops the turn a little
 *   before the limit and asks the same conversation, under the same policy and in the same throwaway home, for its findings
 *   so far (lib/WrapUp.ts). That result is `verdict: "timeout"` with `partial: true`. A passing service error earns one
 *   more run on the plan, and a helper stopped by a signal writes its result before it exits.
 *
 * Usage:
 *   Google worker lanes require macOS Seatbelt.
 *   bun GeminiProgress.ts --slug <slug> --cwd <absolute dir> --agent <Name> --lane <neon|carbon>
 *     [--sandbox workspace-write|read-only] [--reasoning-effort low|medium|high|xhigh] [--timeout-ms N] [--prompt <text>]
 * The prompt is read from stdin when --prompt is omitted.
 */

import "./LoadSecrets";
import { withAgentCard } from "./StartupContext";
import { spawn } from "node:child_process";
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { addTokens, recordWorkerRun, geminiTokens, keyBlockedReason, type PlanFailure, type WorkerRun } from "./lib/WorkerRun";
import { dirname, join } from "node:path";
import { homedir, tmpdir } from "node:os";
import process from "node:process";
import { CROSS_VENDOR, isRetiredArgonModel } from "./models";
import { cacheDir } from "./lib/CacheDir";
import { recordModelUse } from "./lib/ModelUse";
import { confinedSlugDir, runFiles, runBinding, stampBinding, resolveWorkDir, extraWritableDirs, type RunBinding } from "./CodexProgress";
import { assertSafeDestination, openPrivateAppend, UnsafeDestinationError, writeFileNoFollow } from "./lib/NoFollowWrite";
import { WRAP_UP_PROMPT, wrapUpPlan, closingLimitMs, answerIsPartial, limitReason, stoppedReason, planWithRetry } from "./lib/WrapUp";
// The profiles and the agy environment live in a module that loads no secret (Router R366); re-exported for callers and tests.
import { workerProfile, agyProfile, agyEnv, darwinUserCacheDir } from "./lib/AgySandbox";
import { AGY_CONVERSATION_ID, AGY_DENIED_NOTICE, agyNotServed, agyOwnText, agyUnavailable, hasAnswer, parseAgyJson } from "./lib/AgyOutput";
export { AGY_CONVERSATION_ID, AGY_DENIED_NOTICE, agyNotServed, agyOwnText, agyUnavailable, parseAgyJson };
export { workerProfile, agyProfile, agyEnv, darwinUserCacheDir };

export const GEMINI_LANES = ["neon", "carbon"] as const;
export type GeminiLane = (typeof GEMINI_LANES)[number];
const LEVELS = new Set(["low", "medium", "high", "xhigh"]);
/** Google documents xhigh only for Neon and Hydrogen; anything else asked for xhigh runs at high. */
const XHIGH_OK = new Set<GeminiLane>(["neon"]);

export type GeminiArgs = { slug: string; cwd: string | undefined; agent: string; lane: GeminiLane; model: string; sandbox: "workspace-write" | "read-only"; effort: string; timeoutMs: number; prompt: string | undefined; framing: "worker" | "none"; style?: string; outputSchema?: string; planModel?: string };

/** Parse the helper's flags. Throws on anything unknown or malformed. Pure. */
export function parseGeminiArgs(argv: string[]): GeminiArgs {
  const a: Partial<GeminiArgs> = { sandbox: "workspace-write", effort: "medium", timeoutMs: 1_800_000, framing: "worker" };
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, v] = [argv[i], argv[i + 1]];
    if (v === undefined) throw new Error(`${flag} needs a value`);
    if (flag === "--slug") a.slug = v;
    else if (flag === "--cwd") a.cwd = v;
    else if (flag === "--agent") a.agent = v;
    else if (flag === "--lane") { if (!(GEMINI_LANES as readonly string[]).includes(v)) throw new Error(`--lane must be one of ${GEMINI_LANES.join(", ")}`); a.lane = v as GeminiLane; }
    else if (flag === "--sandbox") { if (v !== "workspace-write" && v !== "read-only") throw new Error("--sandbox must be workspace-write or read-only"); a.sandbox = v; }
    else if (flag === "--reasoning-effort") { if (!LEVELS.has(v)) throw new Error("--reasoning-effort must be low, medium, high or xhigh"); a.effort = v; }
    else if (flag === "--timeout-ms") a.timeoutMs = Number(v);
    else if (flag === "--prompt") a.prompt = v;
    else if (flag === "--style") a.style = v;
    else if (flag === "--framing") { if (v !== "worker" && v !== "none") throw new Error("--framing must be worker or none"); a.framing = v; }
    // Harness model usage ISC-10: one exact plan model id (an Orchestrator, say) instead of the lane's own, for head-to-heads. It has no key fallback.
    else if (flag === "--plan-model") { if (!/^[a-z0-9][a-z0-9.-]*$/.test(v)) throw new Error("--plan-model must be an exact plan model id from agy models"); a.planModel = v; }
    else if (flag === "--output-schema") { if (!v.startsWith("/") || !existsSync(v)) throw new Error("--output-schema must be an absolute path to an existing JSON Schema file"); a.outputSchema = v; }
    else throw new Error(`unknown flag ${flag}`);
  }
  // The same limits the run record holds (lib/WorkerRun.ts), so a run that starts can always write its row (Router R460).
  if (!a.slug || !/^[A-Za-z0-9._-]{1,200}$/.test(a.slug)) throw new Error("--slug is required: up to 200 letters, numbers, dots, underscores or hyphens");
  if (!a.agent || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(a.agent)) throw new Error("--agent is required: a plain name of up to 64 characters");
  if (!a.lane) throw new Error("--lane is required");
  if (!Number.isInteger(a.timeoutMs) || (a.timeoutMs as number) <= 0) throw new Error("--timeout-ms must be a positive integer");
  if (a.planModel && isRetiredArgonModel(a.planModel)) throw new Error("--plan-model " + a.planModel + " is retired");
  const model = CROSS_VENDOR[a.lane];
  if (!model) throw new Error(`CROSS_VENDOR.${a.lane} is not set in models.ts`);
  return { ...(a as GeminiArgs), model: a.planModel ?? model };
}

/**
 * Harness model usage ISC-10: a Carbon build runs on Orchestrator (Carbon) (a planner plus an
 * executor) when the plan lists it. In the 2026-12-09 head-to-head on four hidden-test build tasks, Orchestrator (Carbon)
 * passed all four in 82–160 s while Carbon at high took 271–275 s and hit the 8-minute limit twice; Orchestrator (Argon)
 * passed all four and was served by the plan, where single Argon was unavailable. Neon builds stay on the single model (perfect and
 * never timed out), reads stay single-model, and an explicit --plan-model wins. Pure.
 */
export const BUILD_ORCHESTRATOR: Partial<Record<GeminiLane, string>> = { carbon: "gemini-pro-orchestrator" };
export function buildOrchestrator(args: Pick<GeminiArgs, "lane" | "sandbox" | "planModel">, ids: readonly string[] | null, level: PlanLevel): { id: string; level: PlanLevel } | null {
  if (args.planModel || args.sandbox !== "workspace-write") return null;
  const id = BUILD_ORCHESTRATOR[args.lane];
  return id && ids?.includes(id) ? { id, level } : null;
}

/** The effort asked for and, when the run went lower, a plain note saying so, so a lowered level is never silent (Harness model usage ISA ISC-21). Pure. */
export function loweredNote(asked: string, ran: string): { effort_asked: string; level_note?: string } {
  return { effort_asked: asked, ...(asked !== ran ? { level_note: `asked for ${asked}; this model runs at most ${ran} here, so it ran at ${ran}` } : {}) };
}

/**
 * One line of agy's `--output-format stream-json` as an events-file note, or null for a line that adds nothing (Harness
 * model usage ISA ISC-9): `init` names the conversation, a finished step names its type, tool and state, and `result`
 * names how the run ended. Text deltas are left out; the answer is in the final file. Pure.
 */
export function agyStreamNote(line: string): Record<string, unknown> | null {
  if (!line.startsWith("{")) return null;
  let e: { event?: string; conversation_id?: unknown; step_update?: Record<string, unknown>; result?: Record<string, unknown> };
  try { e = JSON.parse(line); } catch { return null; }
  if (e.event === "init") return { type: "agy.init", conversation_id: typeof e.conversation_id === "string" ? e.conversation_id : null };
  if (e.event === "step_update" && e.step_update) {
    const s = e.step_update;
    if (s.state !== "DONE" && s.state !== "ERROR") return null;
    const err = (s.tool_info as { error?: { message?: unknown } } | undefined)?.error?.message;
    return { type: "agy.step", step: s.step_index ?? null, step_type: s.step_type ?? null, tool: s.tool_name ?? null, state: s.state, seconds: s.duration_seconds ?? null, ...(typeof err === "string" ? { error: err.slice(0, 300) } : {}) };
  }
  if (e.event === "result" && e.result) {
    const r = e.result;
    return { type: "agy.result", status: r.status ?? null, finish_reason: r.finish_reason ?? r.stop_reason ?? null, error: typeof r.error === "string" ? r.error.slice(0, 300) : null };
  }
  return null;
}

/** The thinking level the API-key run asks for: the levels Google documents for each model. Pure. */
export function thinkingLevelFor(lane: GeminiLane, effort: string): string {
  return effort === "xhigh" && !XHIGH_OK.has(lane) ? "high" : effort;
}

/** The scratch home's settings.json: API-key auth, no telemetry, no update checks, no saved sessions, the thinking override. Pure. */
export function scratchSettings(model: string, thinkingLevel: string): Record<string, unknown> {
  return {
    security: { auth: { selectedType: "gemini-api-key" }, folderTrust: { enabled: false } },
    general: { enableAutoUpdate: false, enableAutoUpdateNotification: false, checkpointing: { enabled: false } },
    privacy: { usageStatisticsEnabled: false },
    ui: { hideTips: true },
    modelConfigs: { customOverrides: [{ match: { model }, modelConfig: { generateContentConfig: { thinkingConfig: { thinkingLevel } } } }] },
  };
}

/** An ask run: read-only, and the caller's question alone. Worker.ts --mode ask is the one caller that sends both. Pure. */
export function isAskRun(args: { sandbox: string; framing?: string }): boolean {
  return args.sandbox === "read-only" && args.framing === "none";
}

/**
 * The gemini argv for one run. Pure. With framing "none" (Worker.ts --mode ask) no `-p` line follows the piped prompt,
 * so the model reads the caller's question and nothing else. An audit is read-only through plan mode and the read-only
 * profile; an ask is read-only through that profile alone (askProfile), so it runs yolo and keeps its shell.
 * No run carries --sandbox: apiKeyLaunch has already put the whole CLI under Seatbelt, and the CLI must not decide that itself.
 */
export function geminiArgv(args: Pick<GeminiArgs, "model" | "sandbox"> & { framing?: "worker" | "none" }, includeDirs: string[]): string[] {
  const argv = ["-m", args.model, "--approval-mode", args.sandbox === "read-only" && !isAskRun(args) ? "plan" : "yolo", "--skip-trust", "-o", "json"];
  for (const d of includeDirs) argv.push("--include-directories", d);
  if (args.framing !== "none") argv.push("-p", workerTail(args.sandbox));
  return argv;
}

/** The child's environment: an allowlist, so no LifeOS secret but the one key reaches the model's shell. Pure. */
export const SEATBELT_PROFILE = "lifeos-worker";


/** The profile a read-only run (an ask or an audit) uses: ours, then one rule that wins over every write grant above it. */
export const ASK_SEATBELT_PROFILE = "lifeos-ask";
export function askProfile(realHome: string = homedir()): string {
  return `${workerProfile(realHome)}\n;; Read-only run: a shell to read with, and nothing in the task directory can be written.\n(deny file-write* (subpath (param "TARGET_DIR")))\n`;
}

/** The include directories the worker profile has parameters for (INCLUDE_DIR_0..4). */
export const SEATBELT_INCLUDE_SLOTS = 5;

/**
 * The command that runs the CLI under Seatbelt applied by this process, with the parameters the CLI itself would give the
 * profile. The policy text is passed itself, not a path to it. `includeDirs` (a build's extra writable directories, at most
 * SEATBELT_INCLUDE_SLOTS) fill INCLUDE_DIR_0.. in order; every slot left over is /dev/null, so its write grant reaches nothing.
 * SANDBOX tells the CLI it is already inside, so it never relaunches. Pure.
 */
export function askLaunch(geminiArgs: string[], p: { gemini: string; profile: string; targetDir: string; tmpDir: string; homeDir: string; cacheDir: string; includeDirs?: string[] }): { argv: string[]; env: Record<string, string> } {
  const { profile, includeDirs = [], ...paths } = p;
  const checked: [string, string][] = [...Object.entries(paths), ...includeDirs.map((d, i): [string, string] => [`includeDirs[${i}]`, d])];
  for (const [name, value] of checked) if (!value.startsWith("/") || /[\n\0]/.test(value)) throw new Error(`askLaunch: ${name} must be an absolute path, got ${JSON.stringify(value)}`);
  if (includeDirs.length > SEATBELT_INCLUDE_SLOTS) throw new Error(`askLaunch: at most ${SEATBELT_INCLUDE_SLOTS} include directories fit the profile, got ${includeDirs.length}`);
  if (!profile.includes("(deny default)") || profile.includes("\0")) throw new Error("askLaunch: the profile is not a deny-default Seatbelt policy");
  const argv = ["/usr/bin/sandbox-exec", "-D", `TARGET_DIR=${p.targetDir}`, "-D", `TMP_DIR=${p.tmpDir}`, "-D", `HOME_DIR=${p.homeDir}`, "-D", `CACHE_DIR=${p.cacheDir}`];
  for (let i = 0; i < SEATBELT_INCLUDE_SLOTS; i++) argv.push("-D", `INCLUDE_DIR_${i}=${includeDirs[i] ?? "/dev/null"}`);
  // The policy rides the command line (-p), never a file: nothing on disk can be swapped between writing it and applying it.
  argv.push("-p", profile, p.gemini, ...geminiArgs);
  return { argv, env: { SANDBOX: "sandbox-exec", TMPDIR: p.tmpDir, TMP: p.tmpDir, TEMP: p.tmpDir } };
}

/**
 * The launch for one API-key run, whatever its kind: always sandbox-exec around the CLI (askLaunch), never the CLI's own
 * --sandbox. A build gets the worker profile and its extra writable directories (the first SEATBELT_INCLUDE_SLOTS, passed
 * to the CLI as include directories too); an audit or an ask gets the read-only profile and none. Pure given the profile builders.
 */
export function apiKeyLaunch(
  args: Pick<GeminiArgs, "model" | "sandbox"> & { framing?: "worker" | "none" },
  p: { gemini: string; targetDir: string; tmpDir: string; homeDir: string; cacheDir: string; writableDirs: string[]; realHome?: string },
): { argv: string[]; env: Record<string, string>; profileName: string } {
  const build = args.sandbox === "workspace-write";
  const includeDirs = build ? p.writableDirs.slice(0, SEATBELT_INCLUDE_SLOTS) : [];
  const profile = build ? workerProfile(p.realHome) : askProfile(p.realHome);
  const launch = askLaunch(geminiArgv(args, includeDirs), { gemini: p.gemini, profile, targetDir: p.targetDir, tmpDir: p.tmpDir, homeDir: p.homeDir, cacheDir: p.cacheDir, includeDirs });
  return { ...launch, profileName: build ? SEATBELT_PROFILE : ASK_SEATBELT_PROFILE };
}

// ---- Antigravity (agy) on the subscription, the first runner ----
// One Google plan serves the lanes: agy runs the same Gemini 4 models on the installer's own Antigravity plan, so a run
// spends the plan's 5-hour and weekly windows instead of per-token dollars on the API key. agy keeps its login in the macOS Keychain
// under HOME, so the workers get their own home (AGY_HOME), signed in once to the same account: the worker profile keeps
// the installer's real Keychain and ~/.gemini unreadable, and the model's shell sees only this home. The API-key path below
// stays as the fallback for when the plan cannot serve (agy missing, not signed in, a limit reached), and says so.

/** The workers' own Antigravity home (lib/AgyHome.ts, shared with AgyCall and the status line's plan row). */
export { agyHome } from "./lib/AgyHome";
import { agyHome, closeRunHome, makeRunHome, reportSignedOut, signedInLaunch } from "./lib/AgyHome";
import { agyHasSignIn } from "./lib/AgyCall";
import { notServed, planCatalog, planModelFor, type PlanLevel } from "./lib/AgyCatalog";

/** agy's model id for a lane at a thinking level: the level is part of the name (gemini-4-neon-high). Pure. */
export function agyModel(model: string, level: string): string {
  return `${model}-${level}`;
}

/** A brief longer than this goes to agy as a file it is told to read, so the command line never nears ARG_MAX. */
export const AGY_INLINE_PROMPT_MAX = 100_000;
const WORKER_TAIL = "Carry out the worker task given above, in full, then give your report as your final answer.";
/** A read-only run is a review, so its closing line asks for the review, never for a task carried out (Agents ISA ISC-140). Pure. */
export const REVIEW_TAIL = "Give your whole review as your final message.";
export const workerTail = (sandbox: "workspace-write" | "read-only"): string => (sandbox === "read-only" ? REVIEW_TAIL : WORKER_TAIL);

/** agy's session-only settings (never saved): its shell commands and its file reads are allowed, because headless agy
 *  auto-denies the "command" permission, the "read_file" permission for any path outside the task directory, and the
 *  "write_file" permission (2026-12-03: every audit whose brief named a file elsewhere, such as an ISA, ended with no
 *  answer, and every build fell to the API key at its first file write). The run's
 *  confinement is the Seatbelt policy around it, not agy's prompt: that policy already decides what is readable
 *  (every credential store is denied) and writable (the task directory, or nothing on a read-only run).
 *  agy's own terminal sandbox is off: it wraps each command in
 *  sandbox-exec, which macOS refuses to nest inside ours (sandbox_apply: Operation not permitted, exit 71), so every shell
 *  command in a run failed; the Seatbelt policy around agy stays the boundary (Agents ISA ISC-146).
 *  agentMode "" (default mode) goes with it: agy 1.5.7+ defaults to auto mode, which turns the sandbox on regardless. */
export const AGY_SESSION_SETTINGS = JSON.stringify({ permissions: { allow: ["command(*)", "read_file(*)", "write_file(*)"] }, agentMode: "", enableTerminalSandbox: false, useG1Credits: false });
/** Every headless agy launch: no slash command or skill expands from the prompt (an ask that starts with "/" reaches the
 *  model as text), and purchased AI credits are never spent when the plan's quota runs out; a run then falls back as
 *  for any limit (Harness model usage ISA ISC-5, ISC-6; antigravity.google/docs/cli/credits, read 2026-12-09). */
export const AGY_HEADLESS_FLAGS = ["--disable-slash-commands"] as const;


/** The agy argv after the binary. The prompt rides one -p= argument; a long one is a pointer to its file; an answer
 *  style (Ask.ts) follows the question as a separate paragraph. Pure. */
export function agyArgv(model: string, prompt: string, framing: "worker" | "none", promptFile?: string, style?: string, tail: string = WORKER_TAIL, conversation?: string, schemaFile?: string): string[] {
  // A closing turn (Agents ISA F18) resumes the conversation the run just stopped; the id is agy's own, read from its result.
  if (conversation !== undefined && !AGY_CONVERSATION_ID.test(conversation)) throw new Error(`agyArgv: not an agy conversation id: ${JSON.stringify(conversation)}`);
  const body = promptFile ? `Your full brief is in the file ${promptFile}. Read all of it first, then ${framing === "none" ? "answer it" : "carry it out"}.` : prompt;
  const styled = style ? `${body}\n\nAnswer style: ${style}` : body;
  const text = framing === "none" ? styled : `${styled}\n\n${tail}`;
  return ["--model", model, "--output-format", "stream-json", "--print-timeout", "0", "--settings", AGY_SESSION_SETTINGS, ...AGY_HEADLESS_FLAGS, ...(schemaFile ? ["--json-schema", schemaFile] : []), ...(conversation ? ["--conversation", conversation] : []), `-p=${text}`];
}



export function childEnv(home: string, apiKey: string, env: NodeJS.ProcessEnv = process.env, profile: string = SEATBELT_PROFILE): Record<string, string> {
  const out: Record<string, string> = { GEMINI_CLI_HOME: home, GEMINI_API_KEY: apiKey, SEATBELT_PROFILE: profile, NO_COLOR: "1", TERM: "dumb" };
  for (const k of ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LIFEOS_PARENT_RUN_ID"]) if (env[k]) out[k] = env[k] as string;
  return out;
}

export const coAuthorTrailer = (model: string) => `Co-Authored-By: ${model} <noreply@google.com>`;

/** Pull the final message and output tokens out of the CLI's `-o json` stdout. Pure. */
export function parseCliJson(stdout: string, model: string): { message: string; outputTokens: number; error: string | null; stats?: unknown } {
  const start = stdout.indexOf("{");
  if (start < 0) return { message: "", outputTokens: 0, error: "the CLI printed no JSON" };
  try {
    const j = JSON.parse(stdout.slice(start)) as { response?: string; error?: { message?: string }; stats?: { models?: Record<string, { tokens?: { candidates?: number; thoughts?: number } }> } };
    const t = j.stats?.models?.[model]?.tokens;
    return { message: typeof j.response === "string" ? j.response : "", outputTokens: (t?.candidates ?? 0) + (t?.thoughts ?? 0), error: j.error?.message ?? null, stats: j.stats };
  } catch (e) {
    return { message: "", outputTokens: 0, error: `the CLI's JSON did not parse: ${String(e)}` };
  }
}

/** True once this helper has written its result; a signal after that leaves the result as it is. */
let resultWritten = false;
function finish(line: string, resultFile: string | null, binding: RunBinding | null): void {
  const stamped = stampBinding(line, binding);
  if (resultFile) writeRunArtifact(resultFile, `${stamped}\n`);
  resultWritten = true;
  process.stdout.write(`${stamped}\n`);
}

async function readPrompt(explicit: string | undefined): Promise<string> {
  return (explicit ?? (await Bun.stdin.text())).trim();
}

type RunPaths = ReturnType<typeof runFiles>;
type Note = (event: Record<string, unknown>) => void;

function writeRunArtifact(path: string, content: string): void {
  writeFileNoFollow(path, content, { root: dirname(path), mode: 0o600 });
}

function watchChild(child: ReturnType<typeof spawn>, pidFile: string): (sig: NodeJS.Signals) => void {
  const stop = (sig: NodeJS.Signals) => {
    try { if (child.pid) process.kill(-child.pid, sig); } catch { /* already gone */ }
  };
  try {
    writeRunArtifact(pidFile, JSON.stringify({ wrapperPid: process.pid, childPid: child.pid }));
  } catch (error) {
    child.on("error", () => { /* the artifact error is reported by the caller */ });
    stop("SIGKILL");
    throw error;
  }
  stopChild = stop;
  return stop;
}

/** `commit` writes the final file and the run's records. Main calls it once, on the result that stands, so a run tried twice leaves one row. */
type PlanResult = { served: true; line: string; exitCode: number; commit: () => void } | ({ served: false; commit?: () => void; line?: string } & PlanFailure);

/** Stops the child that is running now. One helper runs one child at a time; main's signal handler calls this. */
let stopChild: ((sig: NodeJS.Signals) => void) | null = null;
/** The signal that is stopping this helper, once one has arrived; the turn in flight then waits for the handler to finish the run. */
let stopSignal: string | null = null;
/** Removes the run's throwaway home, for the path that ends the helper on a signal. */
let closeHome: (() => void) | null = null;
const parked = (): Promise<never> => new Promise<never>(() => { /* the signal handler ends the process */ });

/** The result a helper stopped by a signal leaves, so a waiter reads why the run ended (Agents ISA ISC-158). Pure. */
export function stoppedLine(signal: string, durationMs: number, paths: { eventsFile: string; finalFile: string }, model: string): string {
  return JSON.stringify({ verdict: "error", exit_code: null, events_file: paths.eventsFile, final_file: paths.finalFile, duration_ms: durationMs, final_message: "", model, reason: stoppedReason(signal, durationMs) });
}

/** One run on the Antigravity plan under Seatbelt, or why the plan cannot serve it. Never runs agy unconfined. */
async function runAgy(args: GeminiArgs, paths: RunPaths, dir: string, prompt: string, level: string, note: Note, promptPath: string, budgetMs: number = args.timeoutMs): Promise<PlanResult> {
  // ISC-1: a lane model the plan does not serve goes to its fallback at once,
  // asked before agy's own presence so a machine without agy still sends such a model to its key path.
  const catalog = await planCatalog();
  const planned = buildOrchestrator(args, catalog?.ids ?? null, level as PlanLevel) ?? planModelFor(args.model, level as PlanLevel, catalog?.ids ?? null);
  if (!planned) return { served: false, code: "model-not-on-plan", reason: notServed(args.model, catalog) ?? `the plan does not serve ${args.model}` };
  const bin = Bun.which("agy") ?? join(homedir(), ".local", "bin", "agy");
  try { realpathSync(bin); } catch { return { served: false, code: "not-installed", reason: "agy (Antigravity's CLI) is not installed" }; }
  level = planned.level;
  const persistent = agyHome();
  // R367: this run works in a throwaway copy of the workers' home, where agy may write its own bin; it is deleted after.
  let home: string;
  try {
    mkdirSync(persistent, { recursive: true, mode: 0o700 });
    home = makeRunHome(persistent);
  } catch (e) { return { served: false, code: "setup-failed", reason: `the run's throwaway home could not be made: ${String(e).slice(0, 160)}` }; }
  closeHome = () => closeRunHome(home, persistent);
  let tmp: string | undefined;
  try {
  const model = planned.id;
  const readOnly = args.sandbox === "read-only";
  const promptFile = Buffer.byteLength(prompt) > AGY_INLINE_PROMPT_MAX ? promptPath : undefined;
  if (promptFile) writeRunArtifact(promptFile, prompt);
  const runTmp = tmp = mkdtempSync(join(realpathSync(tmpdir()), "agy-run-"));
  const target = realpathSync(dir), realHomeDir = realpathSync(home);
  const include = readOnly ? [] : extraWritableDirs(dir, args.sandbox).slice(0, 5).map((d) => realpathSync(d));
  const sbArgs = ["-D", `TARGET_DIR=${target}`, "-D", `TMP_DIR=${runTmp}`, "-D", `HOME_DIR=${realHomeDir}`,
    "-D", `CACHE_DIR=${darwinUserCacheDir()}`];
  for (let i = 0; i < 5; i++) sbArgs.push("-D", `INCLUDE_DIR_${i}=${include[i] ?? "/dev/null"}`);
  // The policy rides the command line (-p), never a file, as an ask's always has.
  const policy = agyProfile(homedir(), realHomeDir, readOnly, true);
  note({ type: "agy.run.started", model, thinking_level: level, sandbox: args.sandbox, cwd: dir, ts: new Date().toISOString() });
  const startMs = Date.now();
  // One agy turn under the run's policy, home and temp folder. The closing turn (Agents ISA F18) goes through here too,
  // so it cannot start on anything wider than the run it closes.
  // Router R408: nothing is read off the live stream as the plan refusing. The model's answer rides stdout and its tools'
  // output rides stderr, so a phrase like "rate limit" there once killed a good run; agy's own result decides, after it ends.
  // A signed-out home therefore waits out agy's 60-second login prompt once before it falls back.
  const turn = async (agyArgs: string[], limitMs: number): Promise<{ code: number | null; stdout: string; errText: string; timedOut: boolean; sandboxRefused: boolean }> => {
    if (stopSignal) await parked(); // nothing starts once a signal has arrived
    // agy reads its sign-in once from a pipe on fd 3, so neither it nor its tools can read the file (lib/AgyHome.ts).
    const launch = signedInLaunch(persistent, "/usr/bin/sandbox-exec", [...sbArgs, "-p", policy, bin, ...agyArgs]);
    const child = spawn(launch.cmd, launch.args, { cwd: dir, env: agyEnv(home, runTmp) as NodeJS.ProcessEnv, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const endGroup = watchChild(child, paths.pidFile);
    const chunks: Buffer[] = [];
    let sandboxRefused = false, stdoutEnded = false, errText = "";
    let pending = "";
    // ISC-9: each finished step goes to the events file as it happens, so a long run shows its progress and a stopped one shows how far it got.
    child.stdout.on("data", (b: Buffer) => {
      chunks.push(b);
      pending += b.toString("utf8");
      let nl: number;
      while ((nl = pending.indexOf("\n")) >= 0) { const n = agyStreamNote(pending.slice(0, nl)); pending = pending.slice(nl + 1); if (n) note({ ...n, ts: new Date().toISOString() }); }
    });
    child.stdout.once("end", () => { stdoutEnded = true; });
    child.stderr.on("data", (b: Buffer) => { const t = b.toString(); if (/sandbox_apply|sandbox-exec:/.test(t)) sandboxRefused = true; errText = (errText + t).slice(-65_536); note({ type: "agy.stderr", text: t.slice(0, 4000) }); });
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => { timedOut = true; endGroup("SIGTERM"); killTimer = setTimeout(() => endGroup("SIGKILL"), 5000); killTimer.unref(); }, limitMs);
    const code: number | null = await new Promise((res) => { child.once("exit", (c: number | null) => res(c)); child.once("error", () => res(null)); });
    clearTimeout(timer);
    // Anything a stopped turn left in its group goes now, while the group is still this run's, and the later kill is cancelled.
    if (killTimer) clearTimeout(killTimer);
    if (timedOut) endGroup("SIGKILL");
    stopChild = null;
    if (stopSignal) await parked();
    for (let i = 0; i < 30 && !stdoutEnded; i++) await new Promise((res) => setTimeout(res, 100));
    if (stopSignal) await parked();
    return { code, stdout: Buffer.concat(chunks).toString("utf8"), errText, timedOut, sandboxRefused };
  };
  const split = wrapUpPlan(budgetMs);
  // ISC-20: a schema the caller gave rides --json-schema, from the run's temp folder, the one place agy may read it.
  let schemaFile: string | undefined;
  if (args.outputSchema) { schemaFile = join(runTmp, "output-schema.json"); copyFileSync(args.outputSchema, schemaFile); }
  const first = await turn(agyArgv(model, prompt, args.framing, promptFile, args.style, workerTail(args.sandbox), undefined, schemaFile), split?.mainMs ?? budgetMs);
  const { code, sandboxRefused } = first;
  let parsed = parseAgyJson(first.stdout);
  // agy's structured answer is the run's final message when there is one; the prose answer stays in the events file.
  if ((schemaFile || !parsed.message.trim()) && parsed.structured !== undefined) parsed = { ...parsed, message: JSON.stringify(parsed.structured) };
  // A turn that ended well just as the early stop fired is a finished run, not one that ran out of time.
  const timedOut = first.timedOut && !(code === 0 && !parsed.error && hasAnswer(parsed));
  const why = agyNotServed(parsed, first.stdout, first.errText);
  // Agents ISA ISC-155: a run stopped at its limit is asked, in the same conversation, for what it had found.
  let partial = false;
  if (timedOut && split && parsed.conversation) {
    const closeMs = Math.min(split.wrapMs, closingLimitMs(startMs, budgetMs));
    note({ type: "agy.wrapup.started", conversation_id: parsed.conversation, limit_ms: closeMs, ts: new Date().toISOString() });
    const last = await turn(agyArgv(model, WRAP_UP_PROMPT, "none", undefined, undefined, "", parsed.conversation), closeMs);
    const closing = parseAgyJson(last.stdout);
    partial = !last.timedOut && !closing.error && closing.message.trim().length > 0;
    note({ type: "agy.wrapup.finished", exit_code: last.code, timed_out: last.timedOut, answered: partial, error: closing.error, ts: new Date().toISOString() });
    if (partial) parsed = { ...closing, tokens: addTokens(parsed.tokens, closing.tokens), conversation: parsed.conversation };
  }
  // Text a stopped turn left behind is still only what the run had by its limit, and is marked as that.
  partial = answerIsPartial(timedOut ? "timeout" : "", parsed.message, partial);
  try { unlinkSync(paths.pidFile); } catch { /* gone */ }
  const durationMs = Date.now() - startMs;
  note({ type: "agy.run.finished", exit_code: code, duration_ms: durationMs, output_tokens: parsed.tokens?.output ?? 0, error: parsed.error, ...(partial ? { partial: true } : {}) });
  const verdict = timedOut ? "timeout" : code === 0 && hasAnswer(parsed) && !parsed.error ? "success" : "error";
  let failure: PlanFailure | null = null;
  if (verdict === "timeout") failure = { code: "timeout", reason: limitReason(args.timeoutMs, partial) };
  else if (verdict === "error") {
    if (sandboxRefused && typeof code === "number" && code !== 0) failure = { code: "sandbox", reason: `Seatbelt could not start (sandbox-exec exited ${code}); agy did not run, and it never runs unconfined` };
    else if (why) failure = why;
    else if (parsed.error !== null) failure = { code: parsed.errorCode, reason: parsed.error };
    else if (!hasAnswer(parsed)) failure = { code: "no-answer", reason: `agy exited ${code} with no final message` };
    else failure = { code: "agy-error", reason: `agy exited ${code}` };
  }
  const final = parsed;
  const commit = (): void => {
    writeRunArtifact(paths.finalFile, final.message);
    recordModelUse(args.model, final.tokens?.output ?? 0, process.env, level);
    const recorded = recordWorkerRun({ agent: args.agent, lane: args.lane, runner: "agy", model: args.model, observed_model: model, effort: level, sandbox: args.sandbox, slug: args.slug, cwd: dir, verdict, exit_code: timedOut ? null : code, duration_ms: durationMs, tokens: final.tokens, ...(failure ? { reason: failure.code } : {}) });
    if (recorded !== "recorded" && !recorded.startsWith("skipped")) console.error(`GeminiProgress: worker-run row ${recorded}`);
  };
  const line = JSON.stringify({ verdict, exit_code: timedOut ? null : code, events_file: paths.eventsFile, final_file: paths.finalFile, duration_ms: durationMs, final_message: parsed.message, model: args.model, observed_model: model, thinking_level: level, runner: "agy", ...loweredNote(args.effort, level), ...(partial ? { partial: true } : {}), ...(failure ? { reason: failure.reason } : {}), co_authored_by: coAuthorTrailer(args.model) });
  // A run that ran and failed keeps its own result line (events, final file, runner), so a stop on the key gate reads as that run's error.
  if (verdict === "error" && failure) return { served: false, ...failure, commit, line };
  return { served: true, line, exitCode: verdict === "success" ? 0 : 1, commit };
  } finally {
    removeRunTmp(tmp);
    closeHome = null;
    try { closeRunHome(home, persistent); } catch (e) { console.error(`GeminiProgress: run home not closed: ${String(e).slice(0, 200)}`); }
  }
}

function removeRunTmp(path: string | undefined): void {
  if (path) try { rmSync(path, { recursive: true, force: true }); } catch { /* the OS clears it */ }
}

export default async function main(argv: string[]): Promise<number> {
  let resultFile: string | null = null, binding: RunBinding | null = null;
  let runLock: ReturnType<typeof import("../FLEET/lib/run-record").lockRun> | undefined;
  let eventsFd: number | undefined, runTmp: string | undefined;
  let keyRun: WorkerRun | undefined, keyStartMs = 0;
  try {
    const args = parseGeminiArgs(argv);
    binding = runBinding(args.slug, args.agent, Date.now());
    const slugDir = confinedSlugDir(args.slug);
    runLock = (await import("../FLEET/lib/run-record")).lockRun(slugDir, args.agent);
    const paths = runFiles(slugDir, args.agent);
    assertSafeDestination(paths.resultFile, slugDir);
    resultFile = paths.resultFile;
    const promptPath = join(slugDir, `${args.agent.toLowerCase()}-prompt.md`);
    for (const path of [paths.eventsFile, paths.pidFile, paths.finalFile, promptPath]) assertSafeDestination(path, slugDir);
    for (const f of [paths.resultFile, paths.finalFile]) { try { unlinkSync(f); } catch { /* none from a previous run */ } }
    if (process.platform !== "darwin") {
      finish(JSON.stringify({ verdict: "unavailable", reason: `Google worker lanes require macOS Seatbelt. This host runs ${process.platform === "linux" ? "Linux" : process.platform}.` }), resultFile, binding);
      return 2;
    }
    // Agents ISA ISC-158: a helper stopped by its caller says so in its result, then goes.
    const helperStart = Date.now(), outFile = resultFile, bound = binding;
    const endNow = (sig: string): never => {
      try { unlinkSync(paths.pidFile); } catch { /* none */ }
      try { closeHome?.(); } catch { /* the next run's sweep removes it */ }
      // A result this helper already wrote stands; only a run with none gets the stopped line.
      if (!resultWritten) { try { finish(stoppedLine(sig, Date.now() - helperStart, paths, args.model), outFile, bound); } catch { /* the exit code still says it failed */ } }
      // process.exit skips main's finally, so a key run cut short leaves its row here (Router R451).
      if (keyRun) { try { recordWorkerRun({ ...keyRun, verdict: "stopped", duration_ms: Date.now() - keyStartMs }); } catch { /* the stopped line already says it ended */ } }
      process.exit(1);
    };
    // Kept on for every signal, not just the first: a second one must not end the helper before its result is written.
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => {
      if (stopSignal) return;
      stopSignal = sig;
      // With no child running there is nothing to wait for, and nothing more may start.
      if (!stopChild) endNow(sig);
      stopChild?.("SIGTERM");
      // The child gets five seconds to go, then is killed; the helper leaves only after that, with the home removed and the result written.
      let ticks = 0;
      const wait = setInterval(() => {
        if (stopChild && ++ticks < 50) return;
        clearInterval(wait);
        stopChild?.("SIGKILL");
        endNow(sig);
      }, 100);
    });
    const workDir = resolveWorkDir(args.cwd, args.sandbox);
    if (workDir.ok === false) { finish(JSON.stringify({ verdict: "refused", reason: workDir.reason }), resultFile, binding); return 2; }
    const asked = await readPrompt(args.prompt);
    if (!asked) throw new Error("no prompt provided; pass --prompt or pipe it on stdin");
    const prompt = withAgentCard(asked); // every model this runs is told the system's context and tools (Agents ISC-1124)
    const eventStream = eventsFd = openPrivateAppend(paths.eventsFile, { root: slugDir });
    const note: Note = event => { writeSync(eventStream, `${JSON.stringify(event)}\n`); };
    // The plan first: agy on the Antigravity subscription. Only a run the plan cannot serve falls through to the API key.
    const persistent = agyHome();
    const plan = await planWithRetry(
      // The plan's own list decides the level on agy (ISC-21): a level the plan serves runs as asked, xhigh on Carbon included if Google adds it.
      (budgetMs) => runAgy(args, paths, workDir.dir, prompt, args.effort, note, promptPath, budgetMs),
      args.timeoutMs, () => Date.now() - helperStart,
      {
        hasSignIn: () => agyHasSignIn(persistent),
        reportSignedOut: (reason) => reportSignedOut(reason, persistent),
        note: ({ code, reason }, left) => note({ type: "agy.retry", code, reason, left_ms: left, ts: new Date().toISOString() }),
      },
    );
    if (plan.served) { plan.commit(); finish(plan.line, resultFile, binding); return plan.exitCode; }
    const blocked = keyBlockedReason(plan);
    if (blocked || args.planModel) {
      plan.commit?.();
      if (plan.line) { finish(plan.line, resultFile, binding); return 1; }
      finish(JSON.stringify({ verdict: "unavailable", reason: blocked ?? `[${plan.code}] ${plan.reason}; an exact plan model has no key fallback` }), resultFile, binding);
      return 2;
    }
    const apiKey = process.env.GOOGLE_API_KEY ?? "";
    if (!apiKey) { plan.commit?.(); finish(JSON.stringify({ verdict: "unavailable", reason: `${plan.reason}, and GOOGLE_API_KEY is not set` }), resultFile, binding); return 2; }
    note({ type: "agy.fallback", code: plan.code, reason: plan.reason, ts: new Date().toISOString() });

    const settingsDir = cacheDir("lifeos-gemini-homes", `${args.agent.toLowerCase()}-${args.slug}`, ".gemini");
    const home = dirname(settingsDir);
    const level = thinkingLevelFor(args.lane, args.effort);
    writeRunArtifact(join(settingsDir, "settings.json"), JSON.stringify(scratchSettings(args.model, level), null, 2));
    note({ type: "gemini.run.started", model: args.model, thinking_level: level, sandbox: args.sandbox, cwd: workDir.dir, ts: new Date().toISOString() });

    const gemini = Bun.which("gemini");
    if (!gemini) throw new Error("gemini is not on PATH");
    // The run's own scratch directory, removed when the child is gone.
    runTmp = mkdtempSync(join(realpathSync(tmpdir()), "gemini-run-"));
    const launch = apiKeyLaunch(args, {
      gemini, targetDir: realpathSync(workDir.dir), homeDir: realpathSync(home), tmpDir: runTmp, cacheDir: darwinUserCacheDir(),
      writableDirs: extraWritableDirs(workDir.dir, args.sandbox).map((d) => realpathSync(d)),
    });
    // The Gemini CLI has no schema flag, so on this path the schema rides the prompt (ISC-20).
    const schemaLine = args.outputSchema ? `\n\nEnd with your final answer as one JSON value that follows this JSON Schema, and nothing after it:\n${readFileSync(args.outputSchema, "utf8")}` : "";
    keyStartMs = Date.now();
    const child = spawn(launch.argv[0] as string, launch.argv.slice(1), { cwd: workDir.dir, env: { ...childEnv(home, apiKey, process.env, launch.profileName), ...launch.env } as NodeJS.ProcessEnv, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    keyRun = { agent: args.agent, lane: args.lane, runner: "gemini", model: args.model, observed_model: args.model, effort: level, sandbox: args.sandbox, slug: args.slug, cwd: workDir.dir, verdict: "error", exit_code: null, duration_ms: 0, tokens: null, reason: plan.code };
    const killGroup = watchChild(child, paths.pidFile);
    // A child that dies at once (sandbox-exec refusing the policy) closes stdin under the write: that is reported below, never thrown.
    child.stdin.on("error", () => { /* the exit code and stderr say why */ });
    child.stdin.end((args.style ? `${prompt}\n\nAnswer style: ${args.style}` : prompt) + schemaLine);
    // Bytes are joined before they are decoded, so a character split across two chunks is never corrupted in the saved answer.
    const chunks: Buffer[] = [];
    let stdoutEnded = false;
    child.stdout.on("data", (b: Buffer) => { chunks.push(b); });
    child.stdout.once("end", () => { stdoutEnded = true; });
    let sandboxRefused = false; // sandbox-exec could not apply the profile: nothing ran, and nothing runs without it
    child.stderr.on("data", (b: Buffer) => { if (/sandbox_apply|sandbox-exec:/.test(b.toString())) sandboxRefused = true; note({ type: "gemini.stderr", text: b.toString().slice(0, 4000) }); });
    let timedOut = false;
    // The fallback gets what is left of the caller's limit, never a fresh one.
    const timer = setTimeout(() => { timedOut = true; killGroup("SIGTERM"); setTimeout(() => killGroup("SIGKILL"), 5000).unref(); }, Math.max(Math.min(60_000, args.timeoutMs), args.timeoutMs - (Date.now() - helperStart)));
    const code: number | null = await new Promise((res) => { child.once("exit", (c: number | null) => res(c)); child.once("error", () => res(null)); });
    clearTimeout(timer);
    stopChild = null;
    if (stopSignal) await parked();
    for (let i = 0; i < 30 && !stdoutEnded; i++) await new Promise((res) => setTimeout(res, 100)); // exit can arrive before the last of stdout
    const stdout = Buffer.concat(chunks).toString("utf8");
    try { unlinkSync(paths.pidFile); } catch { /* gone */ }

    const durationMs = Date.now() - keyStartMs;
    const parsed = parseCliJson(stdout, args.model);
    const verdict = timedOut ? "timeout" : code === 0 && parsed.message ? "success" : "error";
    keyRun = { ...keyRun, verdict, exit_code: timedOut ? null : code, duration_ms: durationMs, tokens: geminiTokens(parsed.stats, args.model) };
    note({ type: "gemini.run.finished", exit_code: code, duration_ms: durationMs, output_tokens: parsed.outputTokens, error: parsed.error });
    writeRunArtifact(paths.finalFile, parsed.message);
    recordModelUse(args.model, parsed.outputTokens, process.env, level);
    const reason = verdict === "timeout" ? limitReason(args.timeoutMs, false) : verdict !== "error" ? undefined : sandboxRefused ? `Seatbelt could not start (sandbox-exec exited ${code}); gemini did not run, and it never runs unconfined` : (parsed.error ?? (parsed.message ? `gemini exited ${code}` : `gemini exited ${code} with no final message`));
    finish(JSON.stringify({ verdict, exit_code: timedOut ? null : code, events_file: paths.eventsFile, final_file: paths.finalFile, duration_ms: durationMs, final_message: parsed.message, model: args.model, observed_model: args.model, thinking_level: level, runner: "gemini-api", ...loweredNote(args.effort, level), plan_fallback: plan.reason, ...(reason ? { reason } : {}), co_authored_by: coAuthorTrailer(args.model) }), resultFile, binding);
    return verdict === "success" ? 0 : 1;
  } catch (e) {
    const reason = `GeminiProgress: ${e instanceof Error ? e.message : String(e)}`;
    const refused = e instanceof UnsafeDestinationError;
    console.error(reason);
    const line = JSON.stringify({ verdict: refused ? "refused" : "error", reason });
    if (resultFile || refused) {
      try { finish(line, resultFile, binding); } catch { finish(line, null, binding); }
    }
    return refused ? 2 : 1;
  } finally {
    runLock?.release();
    if (eventsFd !== undefined) closeSync(eventsFd);
    removeRunTmp(runTmp);
    // Router R320: one row after the key run, including when writing its artifacts failed.
    if (keyRun) {
      const recorded = recordWorkerRun({ ...keyRun, duration_ms: keyRun.duration_ms || Date.now() - keyStartMs });
      if (recorded !== "recorded" && !recorded.startsWith("skipped")) console.error(`GeminiProgress: worker-run row ${recorded}`);
    }
  }
}

// No top-level await: the workflow engine bundle reaches this module through a require() (AgenticJudge -> JudgeCall), and Bun refuses a required module with top-level await.
if (import.meta.main) void main(process.argv.slice(2)).then((code) => process.exit(code));
