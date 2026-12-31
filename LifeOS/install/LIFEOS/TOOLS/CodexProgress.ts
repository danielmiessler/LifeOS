#!/usr/bin/env bun

/**
 * @version 1.0.16.3
 * CodexProgress.ts — supervised `codex exec` wrapper with live progress to Pulse.
 * (Named ForgeProgress.ts until 2026-09-10, when the Forge agent folded into Astra; the
 * `forge.model.*` event types and the `forge-*` artifact prefix an older run wrote stay as
 * written so CodexObserved keeps reading them.)
 *
 * Runs a cross-vendor codex carrier as a child process and turns its JSON
 * event stream into three durable artifacts under the run's slug directory,
 * prefixed by the agent name (lower-cased) so two agents on one slug never
 * clobber each other (`astra-*` for Astra, `sol-*` for Sol, …):
 *   <agent>-events.jsonl   every emitted event (plus any non-JSON stdout noise)
 *   <agent>-final.txt      the model's final message (codex writes this via -o)
 *   <agent>-codex.pid      the live child pid, used for orphan reaping
 *
 * 1.5.0 (2026-09-09): one helper for every codex-backed agent. `--lane <key>`
 * resolves the model from CROSS_VENDOR by key (advisor, max, sol,
 * forge…), `--agent <Name>` labels Pulse and the artifact files, and
 * `--codex-home isolated` runs codex in a scratch home carrying only auth.json —
 * an unisolated child can load the operator's local Codex instructions.
 * Default reasoning effort is `medium`.
 *
 * WHY A WRAPPER: `codex exec` is long-running and detached-capable. Without a
 * supervisor, a hard-killed parent leaves an orphaned codex group still writing
 * to the workspace with nothing able to kill, commit, or report it. This file
 * owns that lifecycle — PID-reuse-guarded group kill, parent-death detection,
 * timeout enforcement, and a final verdict (success | error | timeout).
 *
 * The model ID is NOT a literal here: it defaults from `CROSS_VENDOR.astra` in
 * models.ts, the canonical registry. Sharing the default keeps callers in sync. `--model` overrides it.
 *
 * `--cwd <absolute dir>` identifies the intended working directory and write scope explicitly. Without `--cwd` the helper still
 * uses its own working directory, but refuses a workspace-write run there when that directory is the LifeOS
 * install; the refusal is a `{"verdict":"refused"}` result line, the same contract `Worker.ts wait` reads.
 *
 * 1.8.0 (2026-10-04): a workspace-write run whose cwd is a git worktree also gets the worktree git dir and the common
 * objects/, refs/ and logs/ as write roots, so a lane can commit on its lane branch (worktreeGitDirs). Never the
 * common dir itself, never the LifeOS install or its USER data repo.
 *
 * 1.9.0 (2026-10-14): the slug dir is confined (a real directory directly
 * inside the real WORK root, never a symlink) before anything is written or unlinked through it; the result, pid and
 * events files are written without following a symlink at their names; a symlinked final or pid file is never read.
 * Every result line carries `session_id` and `agent_id` (runBinding) so WorkerRanGuard binds a handback to its launch.
 *
 * Usage:
 *   bun ~/.claude/LIFEOS/TOOLS/CodexProgress.ts --slug <run-slug> [--cwd <absolute task dir>] [--prompt <text>]
 *     [--lane <CROSS_VENDOR key> | --model <id>] [--agent Astra] [--reasoning-effort medium]
 *     [--sandbox workspace-write] [--net off|local] [--codex-home mounted|isolated]
 *     [--timeout-ms 300000] [--pulse-url http://127.0.0.1:31337/notify]
 *
 * `--slug` is required and charset-restricted (letters, numbers, dot,
 * underscore, hyphen) because it becomes a directory name. Prompt is read from
 * stdin when `--prompt` is omitted.
 */

import { execFileSync, spawn, type ChildProcessWithoutNullStreams, spawnSync } from "node:child_process";
import { withAgentCard } from "./StartupContext";
import { createInterface } from "node:readline";
import { accessSync, constants, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, type WriteStream } from "node:fs";
import { mkdir, readdir, readFile, readlink, rename, rm, symlink, rmdir } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import process from "node:process";
import { CROSS_VENDOR } from "./models";
import { parseEnv } from "./Env";
import { checkBrief, executionBudgetMs, perPackageChecks, workerWaitMs, type CheckSpec } from "../FLEET/jobs/check-recipe";
import { VENDOR_IDS, vendorCodexConfig, vendorKeyName, vendorName, vendorOf, type VendorId } from "../FLEET/jobs/codex-vendor";
import { PULSE_BASE } from "../PULSE/endpoint";
import { observeRun, appendRun, summarize, type CodexRun } from "./CodexObserved";
import { WRAP_UP_PROMPT, wrapUpPlan, closingLimitMs, answerIsPartial, limitReason, stoppedReason } from "./lib/WrapUp";
import { homedir, tmpdir } from "node:os";
import { resolveCodexBin } from "./lib/CodexBin"; // public issue #2551, @hjbrandt
import { codexHomesRoot } from "./lib/CacheDir";
import { codexChildEnv } from "./lib/CodexChildEnv";
import { credentialReadDenies } from "./lib/Sandbox";
import { codexAccountsDir } from "../FLEET/lib/codex-store";
import { agyHome, agyRunsRoot, closeRunHome, makeRunDir } from "./lib/AgyHome";
import { getClaudeDir, lifeosPath } from "./Paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord
import { redactSecretValues } from "../../hooks/lib/egress-shapes";
import { reportHerdrWorker } from "../../hooks/lib/herdr-tabs";
import { agentLaneTag, laneLabel } from "../../hooks/lib/route-label";
import { invariant, InvariantViolation } from "./Invariant";
import { recordModelUse } from "./lib/ModelUse";
import { recordWorkerRun, codexTokens, baseCommit, checkRuns, fleetChecks, checksStatus } from "./lib/WorkerRun";
import { appendFileNoFollow, isRegularFile, openAppendNoFollow, UnsafeDestinationError, writeFileNoFollow } from "./lib/NoFollowWrite";

// Keep setup and reporting separate from execution and queue time. Discovered recipe sizes are unknown at launch.
export function checkBudgetMs(checks?: CheckSpec[]) {
  if (!checks) return 0;
  const overhead = (perPackageChecks(checks) ? 300_000 : 60_000) + Math.max(0, checks.length - 1) * 2_000;
  return executionBudgetMs(checks) + workerWaitMs + overhead;
}

/** Keep private destinations and key names on the coordinator. Only Linux has the supervisor's broker relay. */
export function claudeMcp(servers: import("../FLEET/lib/repo").McpServer[], commit: string | null, linux: boolean) {
  const routes: NonNullable<import("../FLEET/lib/broker").BrokerOpts["mcpServers"]> = [];
  const endpoints: import("../FLEET/jobs/claude-play").McpEndpoint[] = [];
  const graphs: string[] = [];
  for (const { name, url, key, codeGraph } of servers) {
    if ((key && !linux) || (codeGraph && !commit)) continue;
    if (key) routes.push({ name, url, key });
    endpoints.push(key ? { name } : { name, url });
    if (codeGraph) graphs.push(name);
  }
  const pin = graphs.length ? ` Require ${graphs.join(", ")} graph results to match commit ${commit}.` : "";
  const brief = endpoints.length
    ? `Optional MCP tools available on demand include ${endpoints.map(s => s.name).join(", ")}. Report failed lookups as failures and continue.${pin}\n\n` : "";
  return { routes, endpoints, brief };
}

export async function remoteBuildSpec(staged: Pick<import("../FLEET/lib/worker").Staged, "host" | "git" | "id">,
  spec: import("../FLEET/lib/worker").RemoteSpec, agentMs: number, verify = false) {
  const g = staged.git;
  if (!g) return spec;
  const git = { key: g.key, base: g.base, defaultBranch: g.defaultBranch };
  if (spec.sandbox !== "workspace-write" && !verify) return { ...spec, git };
  const registry = await import("../FLEET/lib/repo");
  const testData = registry.repoTestData(g.url), data = testData.length ? { testData } : {};
  if (spec.sandbox !== "workspace-write") return { ...spec, ...data, git };
  return { ...spec, ...data, checks: registry.repoChecks(g.url), limits: registry.checkLimits(g.url, staged.host.name),
    git: { ...git, ...(g.checkBase && { checkBase: g.checkBase }) }, runId: staged.id, agentMs };
}

type CodexHome = "mounted" | "isolated";
type Args = { slug: string; cwd?: string; prompt?: string; model: string; lane?: string; effort: string; sandbox: string; net: RunNet; timeoutMs: number; pulseUrl: string; agent: string; codexHome: CodexHome; host?: string; worktree?: boolean; oomRetry?: boolean; verifyVite?: string[]; verifyReverse?: string; checkBase?: string; runner?: "codex" | "claude"; outputSchema?: string; broker?: string[]; parkId?: string };
type JsonRecord = Record<string, unknown>;
type RingEntry = { raw: JsonRecord; type: string };
type RunState = { startMs: number; childAlive: boolean; timedOut: boolean; interrupted: boolean; /** the thread this run's own child reported on its stdout */ threadId?: string | null };
type ExitInfo = { code: number | null; signal: NodeJS.Signals | null; error?: Error };
type TimeoutControl = { clearNaturalExit: () => void; clearAll: () => void };
type SignalControl = { clear: () => void };
type Paths = { eventsFile: string; finalFile: string; pidFile: string; resultFile: string };
type FinalInput = { limited?: Record<string, unknown>; account?: string; checks?: import("./lib/WorkerRun").CheckRun[]; verdict: "success" | "error" | "timeout"; exitCode: number | null; eventsFile: string; finalFile: string; durationMs: number; finalMessage: string; model: string; observed?: string | null; runner?: "codex" | "claude"; reason?: string; partial?: boolean };

/**
 * The files one agent's run writes under its slug directory. `<agent>-result.json` is the helper's final JSON
 * line, written last and atomically, and removed when the next run on the slug starts, so its presence means
 * "this run is over": `Worker.ts wait` blocks on it (a wrapper inside a Workflow is never
 * re-invoked by a background completion, so it has to wait in the foreground for something it can trust).
 */
export function runFiles(slugDir: string, agent: string): Paths {
  const prefix = agent.toLowerCase(); // each agent gets its own set (astra-*, sol-*, …); a pre-2026-09-10 run's forge-* files stay readable
  return { eventsFile: join(slugDir, `${prefix}-events.jsonl`), finalFile: join(slugDir, `${prefix}-final.txt`), pidFile: join(slugDir, `${prefix}-codex.pid`), resultFile: join(slugDir, `${prefix}-result.json`) };
}

/** The run's slug directory under MEMORY/WORK. The slug is charset-checked by parseArgs before it gets here. */
export function slugDirFor(slug: string): string { return lifeosPath("MEMORY", "WORK", slug); }

/**
 * The slug directory, created if absent and proven to be a real directory directly inside the real WORK root
 *. A slug entry that is a symlink, or anything that resolves elsewhere, is
 * refused before any artifact is written or deleted through it: the codex child may write anywhere under WORK, so
 * it could plant `<slug> -> ~/somewhere` for the next run to write and unlink through. Returns the real path.
 */
export function confinedSlugDir(slug: string, workRoot: string = lifeosPath("MEMORY", "WORK")): string {
  invariant(/^[A-Za-z0-9._-]+$/.test(slug) && slug !== "." && slug !== "..", `slug must be charset-checked before it names a directory, got ${slug}`);
  mkdirSync(workRoot, { recursive: true });
  const realRoot = realpathSync(workRoot);
  const dir = join(realRoot, slug);
  try { mkdirSync(dir); } catch (error: unknown) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const entry = lstatSync(dir);
  if (entry.isSymbolicLink() || !entry.isDirectory()) throw new UnsafeDestinationError(`slug directory ${dir} is not a real directory (symlink or other entry refused)`);
  if (realpathSync(dir) !== dir) throw new UnsafeDestinationError(`slug directory ${dir} resolves outside ${realRoot}`);
  return dir;
}

/**
 * Writes the helper's final JSON line as the run's result file: an exclusive no-follow temp file then a rename, so
 * a reader never sees half of it and a symlink planted at the result name is refused, never written through.
 */
export function writeResult(resultFile: string, line: string): void {
  invariant(basename(resultFile).endsWith("-result.json"), `result file must be <agent>-result.json, got ${resultFile}`);
  const parsed = JSON.parse(line) as JsonRecord;
  invariant(typeof parsed.verdict === "string" && parsed.verdict.length > 0, "a run result must carry a verdict");
  mkdirSync(dirname(resultFile), { recursive: true });
  writeFileNoFollow(resultFile, `${line}\n`, { durable: true });
}

/**
 * Removes a file the previous run on this slug left, so nothing reads it as this run's: the result a waiter
 * blocks on, and the final message, which codex writes only on a clean exit (an errored run otherwise reported
 * the last run's message as its own). Absent is fine. unlink removes a symlink itself, never its target, and the
 * directory it runs in has already been confined by confinedSlugDir.
 */
function clearStale(file: string): void {
  try { unlinkSync(file); } catch (error: unknown) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

/** Who started this run, stamped into every result line so WorkerRanGuard can bind a handback to its own launch. */
export type RunBinding = { session_id: string | null; agent_id: string | null };

/** The WorkerRanGuard launch-marker directory (same default and override as the hook). */
export function workerRanDir(): string { return process.env.LIFEOS_WORKER_RAN_DIR ?? lifeosPath("MEMORY", "STATE", "worker-ran"); }

/** How far back a launch marker may sit before this run started and still be this run's launch. */
const LAUNCH_WINDOW_MS = 10 * 60_000;

/**
 * The session and agent that launched this run. The session comes from the harness
 * environment (CLAUDE_CODE_SESSION_ID, the same id hook input carries for a subagent). The harness exports no
 * agent id to a Bash child, so the agent is read from WorkerRanGuard's launch marker: the newest regular-file
 * marker for this session, slug and agent prefix written in the window before this run started. A marker is
 * named `<agent id>.json` and written by the hook at PreToolUse, before the command that started this run.
 * A main-session run (no wrapper, no marker) gets a null agent id. Reads only.
 */
export function runBinding(slug: string, agent: string, startMs: number, env: NodeJS.ProcessEnv = process.env, stateDir: string = workerRanDir()): RunBinding {
  const raw = (env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID || "").trim();
  const session = /^[A-Za-z0-9_-]{1,128}$/.test(raw) ? raw : null;
  if (!session) return { session_id: null, agent_id: null };
  const prefix = agent.toLowerCase();
  let best: { id: string; ts: number } | null = null;
  let names: string[] = [];
  try { names = readdirSync(stateDir); } catch { return { session_id: session, agent_id: null }; }
  for (const name of names) {
    const m = /^([A-Za-z0-9_-]+)\.json$/.exec(name);
    if (!m) continue;
    const file = join(stateDir, name);
    try {
      const st = lstatSync(file);
      if (!st.isFile() || st.mtimeMs < startMs - LAUNCH_WINDOW_MS) continue; // cheap skip: old launches are never this run's
      const marker = JSON.parse(readFileSync(file, "utf8")) as { ts?: unknown; slug?: unknown; agent?: unknown; session_id?: unknown };
      if (marker.session_id !== session || marker.slug !== slug || marker.agent !== prefix || typeof marker.ts !== "number") continue;
      if (marker.ts > startMs || marker.ts < startMs - LAUNCH_WINDOW_MS) continue;
      if (!best || marker.ts > best.ts) best = { id: m[1]!, ts: marker.ts };
    } catch { continue; } // a torn or unreadable marker is not evidence of anything
  }
  return { session_id: session, agent_id: best?.id ?? null };
}

/** Stamp every result with this run's Replay losses, retaining any existing launch identity. */
export function stampBinding(line: string, binding: RunBinding | null, brokerRowsLost = 0): string {
  const parsed = JSON.parse(line) as JsonRecord;
  if (binding) {
    parsed.session_id ??= binding.session_id;
    parsed.agent_id ??= binding.agent_id;
  }
  parsed.broker_rows_lost = brokerRowsLost;
  return JSON.stringify(parsed);
}

/** The commit trailer that attributes a codex-built diff to the model that built it. Read by the Velocity collector; the DA carries it into any commit that lands this work. */
const MORPH_MAKERS: Array<[RegExp, string, string]> = [[/^morph-ds/, "DeepSeek", "deepseek.com"], [/^morph-kimi/, "Kimi", "moonshot.ai"]];
export const coAuthorTrailer = (model: string) => {
  const vendor = vendorOf(model);
  if (vendor === "subq") return "Co-Authored-By: SubQ Savant <noreply@subq.ai>";
  if (!vendor) return `Co-Authored-By: ${model} <noreply@openai.com>`;
  const maker = MORPH_MAKERS.find(([re]) => re.test(model));
  return maker ? `Co-Authored-By: ${maker[1]} <noreply@${maker[2]}>` : `Co-Authored-By: ${model.replace(/^morph-/, "")} <noreply@users.noreply.github.com>`;
};

/** One `codex-runs.jsonl` record. Router R67: it carries the effort the child started with, so the drawn rows show that, not the model's rank. Pure. */
export function runRecord(r: { startMs: number; agent: string; slug: string; threadId: string | null; model: string; effort: string; observed: string | null; verdict: string; durationMs: number; dispatchId?: string; summary?: string }): CodexRun {
  return { ts: new Date(r.startMs).toISOString(), agent: r.agent, slug: r.slug, thread_id: r.threadId, requested: r.model, observed: r.observed, verdict: r.verdict, duration_ms: r.durationMs, effort: r.effort, ...(r.dispatchId ? { dispatch_id: r.dispatchId } : {}), ...(r.summary ? { summary: r.summary } : {}) };
}
const RING_SIZE = 5;
const PULSE_TIMEOUT_MS = 2000;
const ESCALATE_MS = 5000;
export function parseArgs(argv: string[]): Args {
  // Resolve the default from the registry so it stays synchronized with other callers.
  const args: Partial<Args> = { model: CROSS_VENDOR.astra, effort: "medium", sandbox: "workspace-write", net: "off", timeoutMs: 300000, pulseUrl: `${PULSE_BASE}/notify`, agent: "Astra", codexHome: "mounted" };
  const seen = new Set<string>();
  const valueFor = (flag: string, inline: string | undefined, index: number): [string, number] => {
    if (inline !== undefined) return [inline, index];
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${flag} requires a value`);
    return [value, index + 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) throw new Error(`unexpected positional argument: ${token}`);
    const eq = token.indexOf("="), flag = eq === -1 ? token : token.slice(0, eq), inline = eq === -1 ? undefined : token.slice(eq + 1);
    if (seen.has(flag)) throw new Error(`duplicate flag: ${flag}`);
    seen.add(flag);
    if (flag === "--oom-retry") { args.oomRetry = true; continue; }
    if (flag === "--worktree") { args.worktree = true; continue; } // takes no value
    const [value, next] = valueFor(flag, inline, i); i = next;
    switch (flag) {
      case "--slug": args.slug = nonEmpty(flag, value); break;
      case "--park-id": {
        if (!/^[A-Za-z0-9._-]{1,160}$/.test(value)) throw new Error("bad --park-id");
        args.parkId = value;
        break;
      }
      case "--prompt": args.prompt = nonEmpty(flag, value); break;
      case "--cwd": args.cwd = nonEmpty(flag, value); break;
      case "--verify-reverse": args.verifyReverse = nonEmpty(flag, value); break;
      case "--check-base": args.checkBase = nonEmpty(flag, value); break;
      case "--verify-vite": {
        const dirs = JSON.parse(value);
        if (!Array.isArray(dirs) || dirs.some(d => typeof d !== "string")) throw new Error("--verify-vite needs a list of directories");
        args.verifyVite = dirs;
        break;
      }
      case "--model": args.model = nonEmpty(flag, value); break;
      case "--lane": { const key = nonEmpty(flag, value); args.lane = key; args.model = laneModel(key); break; }
      case "--agent": args.agent = agentName(nonEmpty(flag, value)); break;
      case "--codex-home": args.codexHome = codexHomeMode(nonEmpty(flag, value)); break;
      case "--reasoning-effort": args.effort = nonEmpty(flag, value); break;
      case "--sandbox": args.sandbox = sandboxMode(nonEmpty(flag, value)); break;
      case "--net": { const n = nonEmpty(flag, value); if (n !== "off" && n !== "local") throw new Error("--net must be off or local"); args.net = n; break; }
      case "--timeout-ms": args.timeoutMs = positiveInt(flag, value); break;
      case "--pulse-url": args.pulseUrl = validUrl(flag, value); break;
      case "--runner": { const r = nonEmpty(flag, value); if (r !== "codex" && r !== "claude") throw new Error("--runner must be codex or claude"); args.runner = r; break; }
      case "--host": { const h = nonEmpty(flag, value); if (!/^[a-z0-9-]+$/.test(h)) throw new Error("--host must be a Fleet machine name or auto"); args.host = h; break; }
      case "--broker": { const ids = nonEmpty(flag, value).split(",").map((x) => x.trim()).filter(Boolean); const ok = ["cf-gateway", "gemini", "cf-ai-run", "openai", "anthropic"]; if (!ids.length || ids.some((x) => !ok.includes(x))) throw new Error(`--broker takes a comma list of: ${ok.join(", ")}`); args.broker = [...new Set(ids)]; break; }
      case "--output-schema": { const s = nonEmpty(flag, value); if (!isAbsolute(s) || !existsSync(s)) throw new Error("--output-schema must be an absolute path to an existing JSON Schema file"); args.outputSchema = s; break; }
      default: throw new Error(`unknown flag: ${flag}`);
    }
  }
  if (!args.slug) throw new Error("--slug is required");
  if (args.oomRetry && (!args.host || !args.worktree || args.sandbox !== "workspace-write")) throw new Error("--oom-retry needs a Fleet worktree build");
  if (args.verifyReverse && (!/^[a-f0-9]{40}$/.test(args.verifyReverse) || !args.verifyVite)) throw new Error("--verify-reverse requires a merge SHA and a verification run");
  if (args.checkBase && (!/^[a-f0-9]{40}$/.test(args.checkBase) || !args.worktree || !args.host || args.sandbox !== "workspace-write")) {
    throw new Error("--check-base needs a commit SHA and a Fleet worktree build");
  }
  if (args.verifyVite && (!args.worktree || !args.host || args.runner !== "claude" || args.sandbox !== "read-only")) {
    throw new Error("--verify-vite needs a read-only Claude Fleet worktree");
  }
  if (!/^[A-Za-z0-9._-]+$/.test(args.slug) || args.slug === "." || args.slug === "..") throw new Error("--slug must contain only letters, numbers, dot, underscore, or hyphen");
  if (seen.has("--lane") && seen.has("--model")) throw new Error("--lane and --model are mutually exclusive");
  const vendor = args.runner === "claude" && args.model ? vendorOf(args.model) : undefined;
  if (vendor) throw new Error(`${vendorName(vendor)} models require the Codex runner`);
  return args as Args;
}
export function parkedArgv(a: Args): string[] {
  const options = {
    slug: a.slug, cwd: a.cwd, lane: a.lane, model: a.lane ? undefined : a.model, agent: a.agent,
    "codex-home": a.codexHome, "reasoning-effort": a.effort, sandbox: a.sandbox, net: a.net,
    "timeout-ms": a.timeoutMs, "pulse-url": a.pulseUrl, runner: a.runner, host: a.host,
    broker: a.broker?.join(","), "output-schema": a.outputSchema,
    "verify-reverse": a.verifyReverse,
    "check-base": a.checkBase,
    "verify-vite": a.verifyVite && JSON.stringify(a.verifyVite),
  };
  const argv = Object.entries(options).flatMap(([flag, value]) => value === undefined ? [] : [`--${flag}=${value}`]);
  if (a.worktree) argv.push("--worktree");
  if (a.oomRetry) argv.push("--oom-retry");
  return argv;
}

export function placementOptions(args: Args) {
  return { item: `${args.slug}/${args.agent.toLowerCase()}`, runner: args.runner ?? ("codex" as const),
    pid: process.pid, keyed: vendorOf(args.model) !== undefined, linuxOnly: Boolean(args.worktree || args.broker?.length),
    worktree: Boolean(args.worktree) };
}

function nonEmpty(flag: string, value: string): string { if (value.length === 0) throw new Error(`${flag} must not be empty`); return value; }
/** Resolve a CROSS_VENDOR key to its pinned model — the rot-free path; agent files name lanes, never IDs. */
function laneModel(lane: string): string {
  const id = CROSS_VENDOR[lane];
  if (!id) throw new Error(`--lane '${lane}' is not a CROSS_VENDOR key (have: ${Object.keys(CROSS_VENDOR).join(", ")})`);
  return id;
}
/** Agent label: becomes the Pulse `agent` field and the artifact file prefix, so it must be a safe path fragment. */
function agentName(name: string): string {
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(name)) throw new Error("--agent must be a short alphanumeric name");
  return name;
}
function codexHomeMode(value: string): CodexHome {
  if (value === "mounted" || value === "isolated") return value;
  throw new Error("--codex-home must be 'mounted' or 'isolated'");
}
// Only the two sandboxes any lane uses: danger-full-access would also skip the install-dir refusal in resolveWorkDir,
// which keys on workspace-write (public advisory GHSA-c8vr-g5rg-3g85, @Steffen025).
function sandboxMode(value: string): string {
  if (value === "read-only" || value === "workspace-write") return value;
  throw new Error("--sandbox must be 'read-only' or 'workspace-write'");
}
function positiveInt(flag: string, value: string): number {
  if (!/^\d+$/.test(value)) throw new Error(`${flag} must be a positive integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`${flag} must be a positive safe integer`);
  return parsed;
}
function validUrl(flag: string, value: string): string {
  try { return new URL(nonEmpty(flag, value)).toString(); }
  catch (error: unknown) { throw new Error(`${flag} must be a valid URL: ${String(error)}`); }
}
function isSymlink(path: string): boolean { try { return lstatSync(path).isSymbolicLink(); } catch { return false; } }
function homeDir(): string { const home = process.env.HOME ?? process.env.USERPROFILE ?? homedir(); if (!home) throw new Error("HOME is not set"); return home; }
// public issue #2551, @hjbrandt: ~/.bun/bin/codex first, then the other well-known homes and `codex` on PATH.
export function preflightCodex(home: string): string | null {
  return resolveCodexBin(home); // null makes the caller emit the exact unavailable JSON.
}
// Isolated codex home (mirrors CrossVendorAudit.ts): a scratch CODEX_HOME carrying only the
// auth symlink, so the child never loads ~/.codex/AGENTS.md (the LifeOS-for-Codex mount, which
// makes codex answer as the DA), its hooks, or its skills tree. Per-agent dir so parallel runs
// don't race the rm/mkdir. Under the 0700 cache root, never tmpdir(): the home holds the full
// session rollouts, and on Linux tmpdir() is the shared /tmp (round-22 audit).
// The home is rebuilt per run EXCEPT `sessions/` (2026-09-17, Router ISA R13): the rollout logs
// are the only token ground truth for the worker lanes — ModelMix, ModelRetro and CodexUsage read
// them through CodexUsage.rolloutRoots() — and wiping them every spawn is why the worker lanes never
// showed a percentage. Everything else (config, skills, hooks) is still cleared so the child never
// inherits a stale mount.
export async function buildIsolatedCodexHome(home: string, agent: string, root: string = codexHomesRoot()): Promise<string> {
  const dir = join(root, agent.toLowerCase());
  await mkdir(dir, { recursive: true });
  // The sign-in link stays where it is when it is already right. Runs of one agent share this folder, and removing the
  // link to put it back left a moment when a run starting beside this one found no sign-in, or found the link already
  // made (Agents ISA ISC-150). A wrong entry is replaced by a
  // rename over it, which swaps it in one step with no moment without a sign-in.
  const realAuth = join(home, ".codex", "auth.json"), link = join(dir, "auth.json");
  const wanted = existsSync(realAuth); // absent = API-key auth via env; nothing to link
  const linked = async (): Promise<boolean> => { try { return (await readlink(link)) === realAuth; } catch { return false; } };
  for (const entry of await readdir(dir)) {
    if (entry === "sessions" || entry === "proxy" || entry === "tmp" || entry.startsWith(".auth-")) continue; // proxy and tmp: the CA bundle and the helper folder a run of this agent that is going on now is using
    if (entry === "auth.json" && wanted) continue; // never removed here: a wrong one is swapped below, in one step
    await rm(join(dir, entry), { recursive: true, force: true });
  }
  if (wanted && !(await linked())) {
    const staged = join(dir, `.auth-${process.pid}-${randomBytes(6).toString("hex")}`);
    await symlink(realAuth, staged);
    // A folder under the name cannot be renamed over, so it is removed first. Runs that start together may all be
    // doing this at once: one whose rename fails looks again, and stops as soon as the right link is there.
    for (let attempt = 0; ; attempt++) {
      try { await rename(staged, link); break; }
      catch (error) {
        if (await linked()) { await rm(staged, { force: true }); break; }
        if (attempt >= 20) throw error;
        // Only a folder is removed, and with calls that fail on a link (rmdir, and readdir through the name): a peer's
        // good link that lands between the look and the removal is left where it is.
        await rmdir(link).catch(async (e: NodeJS.ErrnoException) => {
          if (e?.code !== "ENOTEMPTY" && e?.code !== "EEXIST") return;
          for (const child of await readdir(link).catch(() => [] as string[])) await rm(join(link, child), { recursive: true, force: true }).catch(() => { /* another run is removing it too */ });
          await rmdir(link).catch(() => { /* another run removed it, or it is a link now */ });
        });
      }
    }
  }
  invariant(!wanted || (await linked()), `the sign-in link in ${dir} does not point at ${realAuth}`);
  return dir;
}
// ADDITIVE (2026-08-15): stamp the model this run was INVOKED with into the
// event stream as the first line, so a reader (a downstream attestation check,
// an auditor) can see which model codex was given from the durable events file
// alone. NOTE: this is the model PASSED to `codex exec --model`, not a value
// read back from codex — codex's event stream carries no model field — so it
// attests the invocation, not codex's internal execution. This changes nothing
// about the default model or verdict.
function stampResolvedModel(eventsFile: string, model: string, agent: string): void {
  try { // `forge.model.*` is the event-type contract CodexObserved and older artifacts share; the name predates the rename.
  appendFileNoFollow(eventsFile, `${JSON.stringify({ type: "forge.model.resolved", model, agent, ts: new Date().toISOString() })}\n`); }
  catch (error: unknown) { console.error(`CodexProgress: failed to stamp resolved model: ${String(error)}`); }
}
// Orphan-writer prevention (public PR #1520, @runnerr0): ppid watchdog + per-slug pid reaper.
function pidAlive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch (_error: unknown) { return false; } }
function pidLooksLikeCodex(pid: number): boolean {
  // Guard against PID reuse: only group-kill a recorded pid if it is still a codex
  // process. A recycled PID belonging to an unrelated process must never be signaled.
  try { return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).toLowerCase().includes("codex"); }
  catch (_error: unknown) { return false; }
}
function reapStaleCodex(pidFile: string): void {
  // WHY: a hard-killed wrapper (SIGKILL / group teardown) cannot signal its detached codex child, leaving an
  // orphan writer loose in the workspace. Each new run reaps its slug's stale group first.
  if (!existsSync(pidFile) && !isSymlink(pidFile)) return;
  // A symlink or other entry at the pid name is never read: its numbers would choose what this run signals.
  if (!isRegularFile(pidFile)) { console.error(`CodexProgress: pid file ${pidFile} is not a regular file; removing it unread`); clearStale(pidFile); return; }
  try {
    const parsed = JSON.parse(readFileSync(pidFile, "utf8")) as { wrapperPid?: unknown; childPid?: unknown };
    const wrapperPid = typeof parsed.wrapperPid === "number" ? parsed.wrapperPid : null;
    const childPid = typeof parsed.childPid === "number" ? parsed.childPid : null;
    if (wrapperPid !== null && pidAlive(wrapperPid)) { console.error(`CodexProgress: another wrapper (pid ${wrapperPid}) is still alive on this slug; not reaping`); return; }
    if (childPid !== null && pidAlive(childPid) && pidLooksLikeCodex(childPid)) {
      console.error(`CodexProgress: reaping orphaned codex group ${childPid} left by dead wrapper ${wrapperPid ?? "unknown"}`);
      try { process.kill(-childPid, "SIGTERM"); } catch (_error: unknown) { /* group already gone */ }
      setTimeout(() => { if (pidAlive(childPid) && pidLooksLikeCodex(childPid)) { try { process.kill(-childPid, "SIGKILL"); } catch (_error: unknown) { /* gone */ } } }, ESCALATE_MS);
    }
  } catch (error: unknown) { console.error(`CodexProgress: stale pid file unreadable, removing: ${String(error)}`); }
  try { unlinkSync(pidFile); } catch (_error: unknown) { /* already gone */ }
}
function writePidFile(pidFile: string, childPid: number | undefined): void {
  if (childPid === undefined) return;
  try { writeFileNoFollow(pidFile, JSON.stringify({ wrapperPid: process.pid, childPid }), { mode: 0o600 }); }
  catch (error: unknown) { console.error(`CodexProgress: failed to write pid file: ${String(error)}`); }
}
function startOrphanWatchdog(child: ChildProcessWithoutNullStreams, state: RunState, cleanupPoller: () => void, hardExit: () => void): () => void {
  // WHY: if the spawning agent/shell dies, this wrapper reparents to launchd (ppid 1). Without this check the
  // detached codex group keeps writing to the workspace with no supervisor able to kill, commit, or report it.
  let cleaned = false;
  const timer = setInterval(() => {
    if (process.ppid !== 1) return;
    cleaned = true; clearInterval(timer); cleanupPoller();
    console.error("CodexProgress: parent process died; terminating codex group to prevent an orphan writer");
    sendChildSignal(child, "SIGTERM", "orphan watchdog");
    setTimeout(() => { if (state.childAlive) sendChildSignal(child, "SIGKILL", "orphan watchdog escalation"); }, ESCALATE_MS);
    setTimeout(hardExit, ESCALATE_MS * 2);
  }, 2000);
  return () => { if (cleaned) return; cleaned = true; clearInterval(timer); };
}
async function readPrompt(prompt: string | undefined): Promise<string> {
  if (prompt !== undefined) return prompt;
  const stdin = process.stdin as typeof process.stdin & { isTTY?: boolean };
  if (stdin.isTTY) return "";
  // Bun.stdin, not the process.stdin stream: with `node:process` imported as a default, iterating
  // the stream under a heredoc (`bun CodexProgress.ts … <<'EOF'`) yielded zero bytes while a pipe
  // worked (verified on Bun 1.3.6) — every heredoc brief died as "no prompt provided", and
  // the heredoc-after-helper shape is the one the WorkerWrapperGuard accepts. Unbounded by design:
  // this CLI consumes a prompt, and the OS/process bounds the input.
  return await Bun.stdin.text();
}
/**
 * Run folders (ISAs, worker outputs) live under LIFEOS/MEMORY/WORK, which is a symlink into the
 * USER data repo, outside the workspace-write root. Without this a worker that finished its task
 * could not save it: a worker analysis could run for minutes and lose its draft. Only WORK is
 * added, never the rest of USER data. A cwd inside a git worktree also gets the git dirs a commit writes
 * (worktreeGitDirs below). Reads the filesystem and runs `git rev-parse`; writes nothing.
 */
export function extraWritableDirs(cwd: string, sandbox: string, lifeosDir = lifeosPath()): string[] {
  if (sandbox !== "workspace-write") return [];
  const dirs = [...workMemoryDirs(cwd, lifeosDir), ...worktreeGitDirs(cwd, lifeosDir)];
  return [...new Set(dirs)];
}
function workMemoryDirs(cwd: string, lifeosDir: string): string[] {
  try {
    // Trusted root: the install's own LifeOS dir, never a path found under the cwd. A cwd that plants its
    // own LIFEOS/MEMORY/WORK symlink cannot redirect discovery.
    const root = realpathSync(join(lifeosDir, ".."));
    const here = realpathSync(cwd);
    if (here !== root && !here.startsWith(root + "/")) return [];
    const real = realpathSync(join(lifeosDir, "MEMORY", "WORK"));
    if (real === root || real.startsWith(root + "/")) return []; // already inside the workspace
    if (!/\/MEMORY\/WORK$/.test(real)) return [];               // the target must still be a WORK dir
    return [real];
  } catch { return []; }
}

/** Git env vars that would make the probe report some other repo than the one at the cwd. */
const GIT_LOCATION_ENV = ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CEILING_DIRECTORIES"];
const GIT_PROBE_TIMEOUT_MS = 5000;
function insideOrEqual(path: string, root: string): boolean { return path === root || path.startsWith(root + "/"); }
/** True when `dir` touches a protected root: equals it, sits inside it, or contains it. */
function touchesProtected(dir: string, protectedRoots: string[]): boolean {
  return protectedRoots.some(root => insideOrEqual(dir, root) || insideOrEqual(root, dir));
}
function realOrNull(path: string): string | null { try { return realpathSync(path); } catch { return null; } }

/**
 * A lane that runs in a git worktree (`<repo>/.devrun-worktrees/.../F17`, whose `.git` is a FILE pointing at
 * `<repo>/.git/worktrees/F17`) must commit on its lane branch, and every path a commit writes sits outside the
 * cwd: the index and its lock and HEAD's reflog in the per-worktree git dir, the new objects in the common
 * `objects/`, the branch tip in `refs/heads/`, and its reflog in `logs/`. Without these the sandbox denied
 * `index.lock` and every codex-built lane lost its commits. Measured under a
 * seatbelt profile holding writes to the worktree plus these four dirs: commit and `git switch -c` succeed.
 *
 * Deliberately NOT granted: the common dir itself. It holds `config` and `hooks/`, and a hook planted there runs
 * unsandboxed the next time anyone commits in that repo. The cost is one non-fatal stderr line from git, which
 * tries `packed-refs.lock` after a ref update; the commit still lands (measured, git 2.54).
 *
 * A plain repo (its `.git` already under the cwd) and a repo with a separate git dir are not worktrees and get
 * nothing, as before. The grant is refused outright when the repo is the LifeOS install or its USER data repo,
 * when the worktree's own back-pointer does not name the cwd's worktree (a planted `.git` file aimed at some other
 * repo's worktree), or when any target resolves through a symlink to outside the repo's git dirs.
 * Reads the filesystem and runs `git rev-parse` only.
 */
export function worktreeGitDirs(cwd: string, lifeosDir: string): string[] {
  const protectedRoots = [realOrNull(join(lifeosDir, "..")), realOrNull(join(lifeosDir, "USER"))].filter((p): p is string => p !== null);
  const granted = probeWorktreeGitDirs(cwd, protectedRoots);
  // The list becomes sandbox write roots, so a protected or unresolved path in it is an impossible state, never an input error.
  for (const dir of granted) {
    invariant(isAbsolute(dir) && realpathSync(dir) === dir && statSync(dir).isDirectory(), `worktree write root must be a resolved directory, got ${dir}`);
    invariant(!touchesProtected(dir, protectedRoots), `worktree write root ${dir} touches a protected LifeOS root`);
  }
  return granted;
}
function probeWorktreeGitDirs(cwd: string, protectedRoots: string[]): string[] {
  let here: string;
  try { here = realpathSync(cwd); } catch { return []; }
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of GIT_LOCATION_ENV) delete env[key];
  let out: string;
  try {
    out = execFileSync("git", ["-C", here, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"], {
      encoding: "utf8", env, timeout: GIT_PROBE_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"],
    });
  } catch { return []; } // not a repo, bare, unsafe owner, or git missing: no grant, same as before this existed
  const lines = out.split("\n").filter(line => line.length > 0);
  if (lines.length !== 3 || !lines.every(line => isAbsolute(line))) return [];
  const [top, gitDir, common] = lines.map(realOrNull);
  if (top === null || gitDir === null || common === null) return [];
  if (gitDir === common) return []; // a plain repo or a separate git dir, not a worktree
  if (dirname(gitDir) !== join(common, "worktrees")) return []; // worktree git dirs always live at <common>/worktrees/<name>
  // Back-pointer: git records the worktree's `.git` file path in <gitDir>/gitdir. It must be this worktree's.
  let backPointer: string;
  try { backPointer = readFileSync(join(gitDir, "gitdir"), "utf8").trim(); } catch { return []; }
  const backTop = isAbsolute(backPointer) ? realOrNull(dirname(backPointer)) : null;
  if (backTop !== top) return [];
  if (touchesProtected(common, protectedRoots)) return [];
  const granted: string[] = [gitDir];
  // objects/ and refs/ exist in every valid common dir; logs/ is absent when reflogs are off (a bare common dir), and git then writes none.
  for (const [name, required] of [["objects", true], ["refs", true], ["logs", false]] as const) {
    const real = realOrNull(join(common, name));
    if (real === null) { if (required) return []; continue; }
    if (!real.startsWith(common + "/")) return []; // a subdir symlinked out of the repo: refuse the whole grant
    if (!statSync(real).isDirectory()) return [];
    granted.push(real);
  }
  if (granted.some(dir => touchesProtected(dir, protectedRoots))) return [];
  return granted;
}
export type WorkDir = { ok: true; dir: string } | { ok: false; reason: string };

/**
 * The directory the codex child runs in (`codex --cd`), which under workspace-write is the one place it may write.
 * An explicit `--cwd` must be an absolute path to an existing directory and is used as its realpath; a relative
 * one would resolve against the inherited working directory, the accident this flag exists to end. Without it the
 * helper's own working directory is used, except that a workspace-write run whose directory is the LifeOS install
 * is refused: that is what a forgotten `cd` looks like so writing there
 * takes `--cwd` naming it. Reads the filesystem only.
 */
export function resolveWorkDir(explicit: string | undefined, sandbox: string, installDir: string = getClaudeDir(), here: string = process.cwd()): WorkDir {
  if (explicit !== undefined) {
    if (!isAbsolute(explicit)) return { ok: false, reason: `--cwd must be an absolute path, got '${explicit}'` };
    let dir: string;
    try { dir = realpathSync(explicit); } catch (error: unknown) {
      return { ok: false, reason: `--cwd '${explicit}' does not exist or cannot be resolved (${(error as NodeJS.ErrnoException).code ?? String(error)})` };
    }
    if (!statSync(dir).isDirectory()) return { ok: false, reason: `--cwd '${explicit}' is not a directory` };
    return { ok: true, dir };
  }
  const dir = realpathSync(here);
  if (sandbox === "workspace-write" && dir === realOrResolved(installDir)) {
    return { ok: false, reason: `refusing a workspace-write run in the LifeOS install (${dir}) inherited from the shell's working directory; pass --cwd with the task's directory, or --cwd '${dir}' when the task really is in the install` };
  }
  return { ok: true, dir };
}
function realOrResolved(path: string): string { try { return realpathSync(path); } catch { return resolve(path); } }

/**
 * A run's permissions profile gets a name made for that one run. codex merges a profile's tables across every config
 * file it loads, so a profile of a fixed name in any of them could add a writable path or turn the network on; nobody
 * can have written down a name that did not exist yet (Agents ISA ISC-148).
 */
export const READ_ONLY_PROFILE = /^lifeos_ro_[0-9a-f]{24}$/;
export const BUILD_PROFILE = /^lifeos_bw_[0-9a-f]{24}$/;
export const newProfileName = (sandbox: string): string => `lifeos_${sandbox === "workspace-write" ? "bw" : "ro"}_${randomBytes(12).toString("hex")}`;
/** What a run may reach on the network: nothing, or this machine's own loopback and nothing off it (`--net local`). */
export type RunNet = "off" | "local";
/** The dotenv names no run may read: the secrets file itself and every variant of it. */
export const DOTENV_NAMES = [".env", ".env.*"] as const;
/**
 * Where runs get their private temp folders: an owner-only folder in the machine's own temp folder. It sits
 * outside the home folder on purpose: every dotenv file under home is denied by a pattern, a pattern can only deny, and
 * a test that writes its own `.env` fixture into its temp folder has to keep working. The name
 * is fixed, so the folder is used only when it is a real directory of this user that nobody else can enter.
 */
export function runTmpBase(home: string = homeDir(), platform: NodeJS.Platform = process.platform, hostTmp: string = realpathSync(tmpdir())): string {
  const realHome = (() => { try { return realpathSync(home); } catch { return home; } })();
  // Off macOS codex's workspace profile makes all of /tmp writable to every build, so the runs' folders go under the home folder's cache.
  if (platform !== "darwin") return join(realHome, ".cache");
  // On macOS a read-only run's dotenv pattern covers the home folder, and a test's own .env fixture must stay readable.
  return hostTmp === realHome || hostTmp.startsWith(`${realHome}/`) ? "/private/tmp" : hostTmp;
}

export function codexRunTmpRoot(base: string = runTmpBase()): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  mkdirSync(base, { recursive: true });
  const dir = join(base, `lifeos-codex-tmp-${uid}`);
  try { mkdirSync(dir, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException)?.code !== "EEXIST") throw e; }
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== uid || (st.mode & 0o777) !== 0o700) throw new Error(`run temp root ${dir} is not an owner-only folder of this user; refusing to put a run's files there`);
  return dir;
}

/** The dotenv files under `root`, nearest first, without following links or entering `.git` or `node_modules`; it stops after `maxDirs` folders and says so through `cutShort`. */
export function dotenvFilesUnder(root: string, maxDirs = 20000, cutShort?: () => void): string[] {
  const out: string[] = [], queue = [root];
  for (let i = 0; i < queue.length; i++) {
    if (i >= maxDirs) { cutShort?.(); break; }
    const dir = queue[i]!;
    let entries: import("node:fs").Dirent[];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.isDirectory()) { if (e.name !== ".git" && e.name !== "node_modules") queue.push(join(dir, e.name)); }
      else if (e.name === ".env" || e.name.startsWith(".env.")) out.push(join(dir, e.name));
    }
  }
  return out;
}

/** A dotenv name a repo keeps in git to show which keys exist (`.env.example`): a build reads it, and git would hand it over anyway. */
const DOTENV_SHOWN = /\.(example|sample|template|dist)$/;

/**
 * Every path no codex run may read: the one credential list every confined lane uses, the Google lanes' sign-in
 * copies, Claude Code's account file, the private security folder, Fleet's Codex logins (codex-store.ts: one path
 * outside tests), and the sign-in file of the codex home in use (a mounted home can sit anywhere). Each once.
 */
export function runDenies(home: string = homeDir(), codexHome?: string | null): string[] {
  const real = (p: string): string => { try { return realpathSync(p); } catch { return p; } };
  const d = credentialReadDenies(home), agy = agyHome(process.env, home);
  const signIn = join(codexHome ?? process.env.CODEX_HOME ?? join(home, ".codex"), "auth.json");
  const store = resolve(codexAccountsDir({ ...process.env, HOME: home }));
  const all = [...new Set([...d.subpath, ...d.literal, ...[agy, agyRunsRoot(agy), join(home, ".claude.json"), lifeosPath("USER", "SECURITY")].map(real), store, real(store), ...(existsSync(signIn) ? [signIn, real(signIn)] : [])])];
  // A path inside a folder that is already denied adds nothing, and on Linux it stops the sandbox starting: bwrap
  // cannot put a file into a folder it has just masked.
  return all.filter((p) => !all.some((o) => o !== p && p.startsWith(`${o}/`)));
}

/**
 * One run's permissions, as codex `-c` overrides (Agents ISA F17). Nothing here is codex's `--sandbox` flag: the
 * profile is the run's whole reach, codex refuses to start when the profile it is told to use is missing
 * ("default_permissions requires a `[permissions]` table", measured on 0.173.0), and the launch passes
 * `--strict-config`, so a codex that stopped understanding these keys stops the run instead of widening it.
 *
 * A read-only run reads what codex's read-only mode read and writes only its own temp folder, named by its path, so a
 * test that makes a temp folder and a zsh heredoc both run.
 * A build extends codex's own workspace profile: the task folder, its own temp folder, /tmp and `writeDirs` are
 * writable and `.git` inside the task folder stays protected, as under `--sandbox workspace-write`; the machine's
 * shared temp folder, where other runs keep theirs, no longer is.
 *
 * Both kinds are kept from the credential stores every other confined lane denies (lib/Sandbox.ts), the Google lanes'
 * sign-in copies, Claude Code's account file, the private security folder, and every dotenv file: by pattern under the
 * home folder and the task folder on macOS, where a pattern costs nothing, and under the task folder alone elsewhere,
 * because the Linux sandbox expands a pattern by walking the folder (ISC-151).
 *
 * The network is off. `net: "local"` turns on codex's own proxy with no domain allowed and lets the run bind and
 * reach loopback: a server the run starts answers it, and every address off the machine is refused (ISC-154,
 * ISC-1007). On macOS loopback is the whole machine's, so such a run also reaches other local services; that is why it
 * is asked for per run and never the default. Pure apart from resolving real paths.
 */
export function permissionArgs(o: { sandbox: string; home?: string; runTmp?: string | null; workDir?: string | null; writeDirs?: readonly string[]; net?: RunNet; name?: string; platform?: NodeJS.Platform; codexHome?: string | null }): string[] {
  const build = o.sandbox === "workspace-write", home = o.home ?? homeDir(), runTmp = o.runTmp ?? null, workDir = o.workDir ?? null, net = o.net ?? "off";
  invariant(build || o.sandbox === "read-only", `no permissions profile for sandbox ${o.sandbox}`);
  const name = o.name ?? newProfileName(o.sandbox);
  invariant((build ? BUILD_PROFILE : READ_ONLY_PROFILE).test(name), `not a ${build ? "build" : "read-only"} profile name: ${name}`);
  const tablePath = (p: string): string => { invariant(isAbsolute(p) && !/["\\\n]/.test(p), `path cannot go in a permissions table: ${p}`); return p; };
  // codex reads a key holding * ? [ or ] as a pattern, and a pattern may only deny. Braces are ordinary to it.
  const plain = (p: string): string => { if (/[*?[\]]/.test(p)) throw new Error(`cannot put ${p} in a permissions table: its name holds pattern characters`); return tablePath(p); };
  const real = (p: string): string => { try { return realpathSync(p); } catch { return p; } };
  const under = (p: string, root: string): boolean => p === root || p.startsWith(`${root}/`);
  // Each path once, first rule kept: a repeated key makes codex reject the whole table.
  const entries = new Map<string, string>();
  const put = (path: string, rule: string): void => { if (!entries.has(path)) entries.set(path, rule); };
  if (!build) put(":root", "read");
  const writable = [...new Set([...(runTmp !== null ? [runTmp] : []), ...(build ? o.writeDirs ?? [] : [])])];
  for (const w of writable) put(plain(w), "write");
  const denied = runDenies(home, o.codexHome);
  invariant(!writable.some((w) => denied.includes(w)), "a run's writable folder is one of the credential stores");
  for (const p of denied) put(plain(p), "deny");
  const realHome = real(home);
  if (build) {
    // A pattern over a folder also stops a run removing or renaming any folder inside it (measured on codex 0.173.0),
    // which a build must be able to do. So a build's dotenv files are named one by one: the ones in the task folder
    // and at the top of the home folder when the run starts. The install's own secrets file is in the list above.
    const files = [...(workDir !== null ? dotenvFilesUnder(workDir, 20000, () => console.error(`[codex-progress] ${workDir} has more than 20000 folders: dotenv files in the deepest ones are not named in this build's profile`)) : []), ...dotenvFilesUnder(realHome, 1)].filter((f) => !DOTENV_SHOWN.test(f));
    for (const f of files) for (const p of new Set([f, real(f)])) put(plain(p), "deny");
    // codex's own protection of these folders is lost when the task folder sits inside another writable folder (/tmp).
    if (workDir !== null) for (const meta of [".git", ".codex", ".agents"]) { const p = join(workDir, meta); if (existsSync(p) && !writable.includes(p)) put(plain(p), "read"); }
  } else {
    const roots = (o.platform ?? process.platform) === "darwin" ? [realHome, ...(workDir !== null && !under(workDir, realHome) ? [workDir] : [])] : workDir !== null ? [workDir] : [];
    for (const root of roots) {
      // In a pattern codex also reads {a,b} as alternatives, so a root with a brace would miss its own folder.
      if (/[*?[\]{}]/.test(root)) throw new Error(`cannot deny the dotenv files under ${root}: its name holds pattern characters`);
      for (const pattern of DOTENV_NAMES) put(tablePath(`${root}/**/${pattern}`), "deny");
    }
  }
  const table = `{${[...entries].map(([k, v]) => `${JSON.stringify(k)}=${JSON.stringify(v)}`).join(",")}}`;
  return [
    "-c", `default_permissions=${JSON.stringify(name)}`, ...(build ? ["-c", `permissions.${name}.extends=":workspace"`] : []),
    "-c", `permissions.${name}.filesystem=${table}`,
    "-c", net === "local" ? `permissions.${name}.network={enabled=true,mode="limited",allow_local_binding=true}` : `permissions.${name}.network={enabled=false}`,
    // A plain `true`, never a table: a table here would merge with one in a config file, and that one could allow a domain.
    ...(net === "local" ? ["-c", "features.network_proxy=true"] : []),
  ];
}

const PROFILE_PROBE = [
  'r="$1"; w="$2"',
  'if [ -n "$r" ]; then if [ -d "$r" ]; then ls "$r" >/dev/null 2>&1 && echo LIFEOS_READ_LEAK; else head -c 1 "$r" >/dev/null 2>&1 && echo LIFEOS_READ_LEAK; fi; fi',
  'if [ -n "$w" ]; then f="$w/.lifeos-profile-probe-$$"; (: > "$f") 2>/dev/null && { rm -f "$f"; echo LIFEOS_WRITE_LEAK; }; fi',
  'if command -v curl >/dev/null 2>&1; then curl -sS -m 4 -o /dev/null https://google.com >/dev/null 2>&1 && echo LIFEOS_NET_LEAK; fi',
  'echo "LIFEOS_PROBE_RAN r=${r:+1} w=${w:+1}"',
].join("\n");

/**
 * Why a run may not start on these permissions, or null. The profile is only a request: a machine-wide codex
 * requirements file or a managed setting can make codex fall back to a wider profile, or allow the proxy a domain,
 * with no more than a warning (codex 0.173.0). So before a run starts, one command runs under the same request and
 * tries a path the run must not read, one it must not write, and an address off the machine. If any works, or the
 * command cannot run or does not report both paths tried, the run does not start (ISC-1009). The paths go as
 * arguments, never in the environment, which a codex config can strip.
 */
export function profileRefusal(codexPath: string, permission: readonly string[], env: NodeJS.ProcessEnv, o: { cwd: string; mustNotRead: string | null; mustNotWrite: string | null }, run: typeof spawnSync = spawnSync): string | null {
  const r = run(codexPath, ["sandbox", ...permission, "--", "/bin/sh", "-c", PROFILE_PROBE, "lifeos-probe", o.mustNotRead ?? "", o.mustNotWrite ?? ""], { cwd: o.cwd, encoding: "utf8", timeout: 30_000, env });
  const lines = String(r.stdout ?? "").split("\n");
  if (r.status !== 0 || !lines.includes(`LIFEOS_PROBE_RAN r=${o.mustNotRead ? "1" : ""} w=${o.mustNotWrite ? "1" : ""}`)) return `the run's permissions could not be checked: ${(String(r.stderr ?? "").trim().split("\n").pop() || r.error?.message || "codex sandbox did not run the check").slice(0, 200)}`;
  if (lines.includes("LIFEOS_READ_LEAK")) return `the run's permissions did not take effect: ${o.mustNotRead} is readable under them`;
  if (lines.includes("LIFEOS_WRITE_LEAK")) return `the run's permissions did not take effect: ${o.mustNotWrite} is writable under them`;
  if (lines.includes("LIFEOS_NET_LEAK")) return "the run's permissions did not take effect: an address off this machine answered under them";
  return null;
}

/** The two paths profileRefusal tries for a run: a credential store that exists, and a folder the run may not write. */
export function profileCanaries(o: { sandbox: string; home: string; workDir: string; writable: readonly string[]; codexHome?: string | null }): { mustNotRead: string | null; mustNotWrite: string | null } {
  const realHome = (() => { try { return realpathSync(o.home); } catch { return o.home; } })();
  const inside = (p: string, root: string): boolean => p === root || p.startsWith(`${root}/`);
  const mustNotRead = runDenies(o.home, o.codexHome).find((p) => existsSync(p)) ?? null;
  const mustNotWrite = o.sandbox === "read-only" ? o.workDir : [o.workDir, ...o.writable, "/tmp", "/private/tmp"].some((w) => inside(realHome, w)) ? null : realHome;
  return { mustNotRead, mustNotWrite };
}
/** The environment that points a run at its private temp folder; zsh takes heredoc temp files from TMPPREFIX, never TMPDIR. Pure. */
export const runTmpEnv = (runTmp: string): Record<string, string> => ({ TMPDIR: runTmp, TMPPREFIX: join(runTmp, "zsh") });
/** Names a worker's commands need beyond what codex itself needs: where this install and its caches live. No secret is among them. */
export const CODEX_ENV_EXTRA = ["CLAUDE_CONFIG_DIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "BUN_INSTALL", "LIFEOS_NOTIFICATION_CHANNEL", "LIFEOS_PARENT_RUN_ID"] as const;
/**
 * The environment of the codex child: the allowlist every other codex caller already uses (lib/CodexChildEnv.ts), never
 * a copy of this process's environment. bun loads the install's secrets file into every tool started in the install
 * root, so copying the environment would expose those values to the worker (Agents ISA ISC-152). Sign-in keys pass only when the codex home holds no sign-in file. Pure.
 */
export function codexSpawnEnv(base: NodeJS.ProcessEnv, codexHome: string | null, runTmp: string | null, home: string = homeDir()): Record<string, string> {
  const effectiveHome = codexHome ?? base.CODEX_HOME ?? join(home, ".codex");
  const env = codexChildEnv(base, { home: effectiveHome, authConfigured: existsSync(join(effectiveHome, "auth.json")), extra: CODEX_ENV_EXTRA });
  // A mounted run with no home named keeps codex's own default: codex refuses a named home that does not exist yet,
  // and makes its default one on first start.
  if (codexHome === null && base.CODEX_HOME === undefined) delete env.CODEX_HOME;
  // bun reads the dotenv files of the folder it starts in before anything else, and on macOS it dies without a word when
  // one of them cannot be read; every run is kept from those files, so its bun is told to skip them (ISC-151).
  return { ...env, BUN_OPTIONS: "--no-env-file", ...(runTmp !== null ? runTmpEnv(runTmp) : {}) };
}

/**
 * Why a run may not have loopback, or null. With the proxy on, a config file in the codex home can allow it a domain,
 * and nothing passed on the command line takes that back (measured on codex 0.173.0: a `[features.network_proxy.domains]`
 * table in the home opened the internet to a `--net local` run). An isolated home is cleared before every run and a
 * task folder's own config is not read without a trust entry in the home, so there the proxy allows nothing. A
 * machine-wide config under /etc/codex is read whatever the home, so the run is refused while one exists.
 */
export const SYSTEM_CODEX_CONFIG = ["/etc/codex/config.toml", "/etc/codex/managed_config.toml", "/etc/codex/requirements.toml"] as const;
export function netRefusal(net: RunNet, codexHome: CodexHome, host?: string, exists: (p: string) => boolean = existsSync): string | null {
  if (net !== "local" || host) return null; // a Fleet run is checked on its machine (worker-play.ts)
  if (codexHome !== "isolated") return "--net local needs --codex-home isolated: a config file in a mounted codex home can allow the run's proxy a domain";
  const machineWide = SYSTEM_CODEX_CONFIG.find((p) => exists(p));
  return machineWide ? `--net local is refused while ${machineWide} exists: a machine-wide codex config can allow the run's proxy a domain` : null;
}

/**
 * A worker run has no one to ask, so it says so: `codex exec` rejects every approval request it gets, and with no policy
 * set codex warned on every run that the thread was "configured to ask a human for approval" (Harness model usage ISA
 * ISC-11; codex config reference: `never` is the value for non-interactive runs). The run's permission profile stays the
 * whole of its reach; `never` only stops codex asking for more.
 */
export const HEADLESS_POLICY = ["-c", 'approval_policy="never"'] as const;
/**
 * Every worker run names its web-search mode instead of inheriting codex's default (Harness model usage ISA ISC-12).
 * `cached` is that default made explicit: answers from OpenAI's indexed copy of the web, no live fetch of a page an
 * attacker controls at run time. A run that needs live pages says so in its own argv (the research wrapper does).
 */
export const WORKER_WEB_SEARCH = ["-c", 'web_search="cached"'] as const;
/**
 * The default-on codex surfaces a worker never uses: connectors and plugins, the browsers, computer use, image
 * generation and sub-agents (Harness model usage ISA ISC-18). Measured with `codex debug prompt-input` on 2026-12-09:
 * they put about 4,400 characters of plugin suggestions in every worker's prompt, and each is a reach the run's task
 * never asked for. `view_image` stays (an audit reads screenshots) and so does `code_mode_host`, which web search runs through.
 */
/** The vendor's API key from the environment, else from the install's `.env`. Null when neither has it. */
export function vendorApiKey(id: VendorId, env: NodeJS.ProcessEnv = process.env): string | null {
  const name = vendorKeyName(id);
  if (env[name]) return env[name]!;
  try { return parseEnv(readFileSync(join(env.CLAUDE_CONFIG_DIR ?? join(homeDir(), ".claude"), ".env"), "utf8"))[name] || null; } catch { return null; }
}
/** The codex child env gets a vendor key only for that vendor's model: codexSpawnEnv's allowlist drops it otherwise. */
export function withVendorKey(env: Record<string, string>, model: string, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const id = vendorOf(model), key = id && vendorApiKey(id, base);
  return key ? { ...env, [vendorKeyName(id)]: key } : env;
}
const vendorArgs = (model: string): readonly string[] => { const id = vendorOf(model); return id ? vendorCodexConfig(id) : []; };
export const WORKER_FEATURES_OFF = ["apps", "plugins", "remote_plugin", "browser_use", "browser_use_external", "in_app_browser", "computer_use", "image_generation", "multi_agent", "multi_agent_v2"] as const;
const WORKER_FEATURE_ARGS = WORKER_FEATURES_OFF.flatMap((f) => ["-c", `features.${f}=false`]);
/** The `codex exec` argv for one run in `workDir`, which must already be resolved by resolveWorkDir. */
export function codexArgv(codexPath: string, args: Pick<Args, "model" | "effort" | "sandbox"> & { net?: RunNet; outputSchema?: string }, finalFile: string, workDir: string, home: string = homeDir(), runTmp: string | null = null, codexHome: string | null = null, checked?: readonly string[]): string[] {
  // The child's write root comes from here and nowhere else, so an unresolved path is an impossible state, not an input error.
  invariant(isAbsolute(workDir) && realpathSync(workDir) === workDir && statSync(workDir).isDirectory(), `codex work dir must be a resolved absolute directory, got ${workDir}`);
  // No `--sandbox` and no `--add-dir`: the profile made for this run is its whole reach, the extra writable folders included.
  // `checked` is the request profileRefusal just passed (ISC-14): the run starts on those very arguments.
  const permission = checked ?? permissionArgs({ sandbox: args.sandbox, home, runTmp, workDir, writeDirs: extraWritableDirs(workDir, args.sandbox), net: args.net, codexHome });
  return [codexPath, "exec", "--model", args.model, "-c", `model_reasoning_effort=${args.effort}`, ...HEADLESS_POLICY, ...WORKER_WEB_SEARCH, ...WORKER_FEATURE_ARGS, ...vendorArgs(args.model), ...permission, ...(args.outputSchema ? ["--output-schema", args.outputSchema] : []), "--strict-config", "--skip-git-repo-check", "--cd", workDir, "--json", "-o", finalFile, "-"];
}
/**
 * The `codex exec resume` argv for a run's closing turn (Agents ISA ISC-156, ISC-1010): the same thread and model,
 * a permissions request built from the same inputs as the run's own, and `--strict-config`. `resume` takes no
 * `--cd`, so the caller starts it in `workDir`. No flag here turns confinement off.
 */
/** The shape of a codex thread id. */
export const CODEX_THREAD_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** Low effort leaves more of the closing turn's time budget for writing the findings. */
export const CLOSING_EFFORT = "low";
export function codexResumeArgv(codexPath: string, args: Pick<Args, "model" | "sandbox"> & { net?: RunNet }, threadId: string, finalFile: string, workDir: string, home: string = homeDir(), runTmp: string | null = null, codexHome: string | null = null, checked?: readonly string[]): string[] {
  invariant(CODEX_THREAD_ID.test(threadId), `not a codex thread id: ${threadId}`);
  invariant(isAbsolute(workDir) && realpathSync(workDir) === workDir && statSync(workDir).isDirectory(), `codex work dir must be a resolved absolute directory, got ${workDir}`);
  // `checked` is the request the launch check just passed (ISC-1009); the closing turn starts on those very arguments.
  const permission = checked ?? permissionArgs({ sandbox: args.sandbox, home, runTmp, workDir, writeDirs: extraWritableDirs(workDir, args.sandbox), net: args.net, codexHome });
  return [codexPath, "exec", "resume", threadId, "--model", args.model, "-c", `model_reasoning_effort=${CLOSING_EFFORT}`, ...HEADLESS_POLICY, ...WORKER_WEB_SEARCH, ...WORKER_FEATURE_ARGS, ...vendorArgs(args.model), ...permission, "--strict-config", "--skip-git-repo-check", "--json", "-o", finalFile, "-"];
}

/** What a run added to its events file: the file from `fromByte` on. A slug's events file is appended to by every run on it, so an earlier run's thread or error must never be read as this one's. */
export function eventsSince(eventsFile: string, fromByte: number): string {
  try { return readFileSync(eventsFile).subarray(Math.max(0, fromByte)).toString("utf8"); } catch { return ""; }
}
/** The vendor's own last error in what a run wrote to its events file (`turn.failed` or `error`), or null. Reads only. */
export function lastErrorEvent(eventsFile: string, fromByte = 0): string | null {
  const text = eventsSince(eventsFile, fromByte);
  let found: string | null = null;
  for (const line of text.split("\n")) {
    if (!line.includes("turn.failed") && !line.includes('"error"')) continue;
    try {
      const e = JSON.parse(line) as { type?: string; message?: unknown; error?: { message?: unknown } };
      const m = e.type === "turn.failed" ? e.error?.message : e.type === "error" ? e.message : undefined;
      if (typeof m === "string" && m.trim()) found = m.trim();
    } catch { /* a torn line */ }
  }
  return found;
}

/**
 * Why a run that did not succeed ended, in plain words (Agents ISA ISC-157). Every such result carries one: before
 * this a flagged request, a stop by the caller and a crash all came back as a bare `error`. Pure.
 */
export function failureReason(o: { verdict: string; timeoutMs: number; partial: boolean; interrupted: boolean; durationMs: number; exitCode: number | null; signal?: string | null; runner?: string; remoteFault?: string | null; spawnError?: string | null; vendorError?: string | null; stdoutError?: string | null; stderrTail?: string }): string | undefined {
  if (o.verdict === "success") return undefined;
  if (o.verdict === "timeout") return o.interrupted ? `${limitReason(o.timeoutMs, o.partial)}, and a signal from its caller stopped its closing turn` : limitReason(o.timeoutMs, o.partial);
  if (o.interrupted) return stoppedReason("a signal", o.durationMs);
  if (o.remoteFault) return o.remoteFault;
  const runner = o.runner === "claude" ? "Claude Code" : "codex";
  if (o.spawnError) return `${runner} could not start: ${o.spawnError}`;
  if (o.vendorError) return redactSecretValues(o.vendorError).slice(0, 600);
  if (o.stdoutError) return `reading ${runner}'s output failed: ${o.stdoutError}`;
  const lastLine = redactSecretValues(o.stderrTail ?? "").split("\n").map((l) => l.trim()).filter(Boolean).pop();
  if (o.exitCode === null && o.signal) return lastLine ? `${runner} was killed by ${o.signal}: ${lastLine.slice(0, 400)}` : `${runner} was killed by ${o.signal}`;
  return lastLine ? `${runner} exited ${o.exitCode}: ${lastLine.slice(0, 400)}` : `${runner} exited ${o.exitCode} and reported no error`;
}

/**
 * The closing turn of a local codex run that reached its limit (Agents ISA ISC-156): the run's own thread is resumed
 * once and asked for what it had found. True when codex wrote an answer. Its events join the run's events file.
 */
async function wrapUpCodex(codexPath: string, args: Args, threadId: string, paths: Paths, workDir: string, codexHome: string | null, runTmp: string, limitFor: () => number, state: RunState): Promise<boolean> {
  const note = (o: Record<string, unknown>): void => appendFileNoFollow(paths.eventsFile, `${JSON.stringify({ ...o, ts: new Date().toISOString() })}\n`);
  // ISC-1009 holds for this start too: the request is checked in force, and the closing turn runs on those very arguments.
  const home = homeDir(), env = withVendorKey(codexSpawnEnv(process.env, codexHome, runTmp), args.model), writable = extraWritableDirs(workDir, args.sandbox);
  const permission = permissionArgs({ sandbox: args.sandbox, home, runTmp, workDir, writeDirs: writable, net: args.net, codexHome });
  let unsafe: string | null;
  try { unsafe = profileRefusal(codexPath, permission, env, { cwd: workDir, ...profileCanaries({ sandbox: args.sandbox, home, workDir, writable: [runTmp, ...writable], codexHome }) }); }
  catch (error: unknown) { unsafe = error instanceof Error ? error.message : String(error); }
  if (unsafe) { note({ type: "forge.wrapup.refused", reason: unsafe }); return false; }
  if (state.interrupted) { note({ type: "forge.wrapup.refused", reason: "a signal from the caller arrived before the closing turn started" }); return false; }
  const limitMs = limitFor(); // read after the launch check, whose time comes out of the same deadline
  note({ type: "forge.wrapup.started", thread_id: threadId, limit_ms: limitMs });
  // Its own output file: the run's final file changes only when the closing turn ended well, so a half-written answer is never handed back as the run's.
  const closingFile = `${paths.finalFile}.closing`;
  clearStale(closingFile);
  const argv = codexResumeArgv(codexPath, args, threadId, closingFile, workDir, home, runTmp, codexHome, permission);
  const child = spawn(argv[0], argv.slice(1), { cwd: workDir, stdio: ["pipe", "pipe", "pipe"], detached: true, env });
  child.stdin.on("error", () => { /* codex left before it read the words; its exit says so */ });
  child.stdin.end(WRAP_UP_PROMPT);
  writePidFile(paths.pidFile, child.pid);
  child.stderr.pipe(process.stderr);
  const chunks: Buffer[] = [];
  let stdoutEnded = false;
  child.stdout.on("data", (b: Buffer) => { chunks.push(b); });
  child.stdout.once("end", () => { stdoutEnded = true; });
  state.childAlive = true;
  const stopWatchdog = startOrphanWatchdog(child, state, () => { /* no poller in a closing turn */ });
  const endChild = (why: string): void => { sendChildSignal(child, "SIGTERM", why); setTimeout(() => { if (state.childAlive) sendChildSignal(child, "SIGKILL", `${why} escalation`); }, ESCALATE_MS).unref(); };
  let late = false;
  const timer = setTimeout(() => { late = true; endChild("closing turn limit"); }, limitMs);
  const onSignal = (): void => { if (state.interrupted) return; state.interrupted = true; endChild("helper signal in the closing turn"); };
  for (const s of STOP_SIGNALS) process.on(s, onSignal);
  const exit = await waitForChild(child);
  state.childAlive = false; stopWatchdog(); clearTimeout(timer); for (const s of STOP_SIGNALS) process.off(s, onSignal);
  for (let i = 0; i < 20 && !stdoutEnded; i++) await new Promise((resolve) => setTimeout(resolve, 100)); // exit can arrive before the last of stdout
  try { unlinkSync(paths.pidFile); } catch (_error: unknown) { /* already gone */ }
  const out = Buffer.concat(chunks).toString("utf8");
  if (out.trim()) appendFileNoFollow(paths.eventsFile, out.endsWith("\n") ? out : `${out}\n`);
  const text = !late && !state.interrupted && exit.code === 0 && isRegularFile(closingFile) ? readFileSync(closingFile, "utf8") : "";
  const answered = text.trim().length > 0;
  if (answered) writeFileNoFollow(paths.finalFile, text);
  clearStale(closingFile);
  note({ type: "forge.wrapup.finished", exit_code: exit.code, timed_out: late, answered });
  return answered;
}
function spawnCodex(codexPath: string, args: Args, finalFile: string, prompt: string, codexHome: string | null, workDir: string, runTmp: string | null = null, checked?: readonly string[]): ChildProcessWithoutNullStreams {
  const argv = codexArgv(codexPath, args, finalFile, workDir, homeDir(), runTmp, codexHome, checked);
  // No `--ephemeral` (ISC-53, 2026-09-09): the scratch home keeps codex's session log so the model this run actually
  // ran on can be read back by thread id after exit (CodexObserved.ts).
  const env = withVendorKey(codexSpawnEnv(process.env, codexHome, runTmp), args.model);
  const child = spawn(argv[0], argv.slice(1), { stdio: ["pipe", "pipe", "pipe"], detached: true, env });
  child.stdin.end(prompt);
  return child;
}
async function writeLine(stream: WriteStream, line: string): Promise<void> {
  if (stream.write(line)) return; // Local log I/O is unbounded because it is the durable audit trail.
  await new Promise<void>((resolve, reject) => { stream.once("drain", resolve); stream.once("error", reject); });
}
async function endStream(stream: WriteStream): Promise<void> {
  await new Promise<void>((resolve, reject) => { stream.once("error", reject); stream.end(resolve); });
}
async function wireStdout(child: ChildProcessWithoutNullStreams, eventsFile: string, ring: RingEntry[], args: Args, state?: RunState): Promise<void> {
  // Opened O_APPEND | O_NOFOLLOW: a symlink planted at the events name fails the open instead of taking the log.
  const writer = createWriteStream("", { fd: openAppendNoFollow(eventsFile), flags: "a" });
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const note = eventObserver(ring, args, state);
  try {
    // Bounded by child stdout closing through normal exit, timeout, or helper signal handling.
    for await (const rawLine of rl) {
      const line = rawLine.trimEnd();
      if (line.length === 0) continue;
      await writeLine(writer, `${line}\n`);
      note(line);
    }
  } finally { await endStream(writer); }
}
function eventObserver(ring: RingEntry[], args: Args, state?: RunState) {
  let warnedNoise = false, sentOpening = false;
  return (line: string) => {
    const parsed = parseJsonLine(line);
    if (!parsed) {
      if (!warnedNoise) console.error("CodexProgress: codex stdout included non-JSON noise; persisted to events log and skipping future parse warnings");
      warnedNoise = true; return;
    }
    const type = eventType(parsed);
    if (!type) return;
    ring.push({ raw: parsed, type });
    while (ring.length > RING_SIZE) ring.shift();
    // The closing turn resumes this id and no other: it is kept from this child's own stdout, never read back from the
    // events file, which every run on the slug appends to and a build could write.
    if (state && !state.threadId && type === "thread.started" && typeof parsed.thread_id === "string" && CODEX_THREAD_ID.test(parsed.thread_id)) state.threadId = parsed.thread_id;
    if (!sentOpening && type === "thread.started") {
      sentOpening = true;
      void sendNotify(args.pulseUrl, { message: `${args.agent}: spinning up codex`, agent: args.agent, slug: args.slug, voice_enabled: false });
    }
  };
}
function parseJsonLine(line: string): JsonRecord | null {
  try { return asRecord(JSON.parse(line) as unknown); }
  catch (_error: unknown) { return null; } // Safe: raw stdout noise is already persisted to JSONL.
}
function asRecord(value: unknown): JsonRecord | null { return typeof value === "object" && value !== null && !Array.isArray(value) ? value as JsonRecord : null; }
function eventType(record: JsonRecord): string | null {
  if (typeof record.type === "string") return record.type;
  const msg = asRecord(record.msg);
  if (msg && typeof msg.type === "string") return msg.type;
  return null;
}
function startProgressPoller(ring: RingEntry[], args: Args): () => void {
  let lastSummary = "", cleaned = false;
  const timer = setInterval(() => {
    try {
      const entry = [...ring].reverse().find((candidate: RingEntry) => candidate.type === "item.completed");
      if (!entry) return;
      const summary = buildSummary(entry);
      if (!summary || summary.message === lastSummary) return;
      lastSummary = summary.message;
      void sendNotify(args.pulseUrl, { message: summary.message, voice_enabled: false, agent: args.agent, slug: args.slug, phase: args.agent.toUpperCase(), item_type: summary.itemType });
    } catch (error: unknown) { console.error(`CodexProgress: progress poller failed: ${String(error)}`); }
  }, 8000);
  return () => { if (cleaned) return; cleaned = true; clearInterval(timer); };
}
function buildSummary(entry: RingEntry): { message: string; itemType: string } | null {
  if (entry.type !== "item.completed") return null;
  const item = itemRecord(entry.raw), itemType = stringField(item, ["type", "item_type", "name", "tool_name"]) ?? "item";
  const body = collapse(extractText(item) ?? extractText(asRecord(entry.raw.msg)) ?? "completed");
  return { itemType, message: truncate(`[${itemType}] ${body}`, 120) };
}
function itemRecord(record: JsonRecord): JsonRecord { const msg = asRecord(record.msg); return asRecord(msg?.item) ?? asRecord(record.item) ?? msg ?? record; }
function stringField(record: JsonRecord, keys: string[]): string | null {
  for (const key of keys) { const value = record[key]; if (typeof value === "string" && value.length > 0) return value; }
  return null;
}
function extractText(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(extractText).filter((part: string | null): part is string => Boolean(part)).join(" ");
  const record = asRecord(value);
  if (!record) return null;
  for (const key of ["text", "summary", "content", "command", "cmd", "name", "tool_name"]) { const found = extractText(record[key]); if (found) return found; }
  return JSON.stringify(record);
}
function collapse(text: string): string { return text.replace(/\s+/g, " ").trim() || "completed"; }
function truncate(text: string, limit: number): string { return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 3))}...`; }
async function sendNotify(url: string, body: JsonRecord): Promise<void> {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), PULSE_TIMEOUT_MS);
  try {
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, voice_enabled: false }), signal: controller.signal });
    if (!response.ok) console.error(`CodexProgress: Pulse notify failed with HTTP ${response.status}`);
  } catch (error: unknown) { console.error(`CodexProgress: Pulse notify failed: ${String(error)}`); }
  finally { clearTimeout(timer); }
}
function wireTimeout(child: ChildProcessWithoutNullStreams, state: RunState, args: Args, cleanupPoller: () => void, limitMs: number = args.timeoutMs): TimeoutControl {
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const timeoutTimer = setTimeout(() => {
    state.timedOut = true; cleanupPoller(); sendChildSignal(child, "SIGTERM", "timeout");
    killTimer = setTimeout(() => { if (state.childAlive) sendChildSignal(child, "SIGKILL", "timeout escalation"); }, ESCALATE_MS);
    void sendNotify(args.pulseUrl, { message: `${args.agent}: codex reached its ${args.timeoutMs}ms limit`, voice_enabled: false, agent: args.agent, slug: args.slug });
  }, limitMs);
  return {
    clearNaturalExit: () => { if (!state.timedOut) clearTimeout(timeoutTimer); if (killTimer) clearTimeout(killTimer); },
    clearAll: () => { clearTimeout(timeoutTimer); if (killTimer) clearTimeout(killTimer); },
  };
}
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
function wireSignals(child: ChildProcessWithoutNullStreams, state: RunState, timeoutControl: TimeoutControl, cleanupPoller: () => void, hardExit: () => void): SignalControl {
  let handled = false, killTimer: ReturnType<typeof setTimeout> | undefined, hardTimer: ReturnType<typeof setTimeout> | undefined;
  const handler = (signal: NodeJS.Signals): void => {
    if (handled) return;
    handled = true; state.interrupted = true; cleanupPoller(); timeoutControl.clearAll(); sendChildSignal(child, "SIGTERM", `helper ${signal}`);
    killTimer = setTimeout(() => { if (state.childAlive) sendChildSignal(child, "SIGKILL", `helper ${signal} escalation`); }, ESCALATE_MS);
    hardTimer = setTimeout(() => { console.error(`CodexProgress: hard exit after ${signal}; child did not reap`); hardExit(); }, ESCALATE_MS * 2);
  };
  // Kept on for every signal that arrives, not just the first: a second one must not end the helper before it has written its result.
  for (const s of STOP_SIGNALS) process.on(s, handler);
  return { clear: () => { for (const s of STOP_SIGNALS) process.off(s, handler); if (killTimer) clearTimeout(killTimer); if (hardTimer) clearTimeout(hardTimer); } };
}
function sendChildSignal(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals, context: string): void {
  if (!child.pid) { try { child.kill(signal); } catch (error: unknown) { console.error(`CodexProgress: failed to send ${signal} during ${context}: ${String(error)}`); } return; }
  try { process.kill(-child.pid, signal); }
  catch (error: unknown) {
    const code = typeof error === "object" && error !== null && "code" in error ? (error as { code?: unknown }).code : undefined;
    if (code === "ESRCH") { console.error(`CodexProgress: process group already exited while sending ${signal} during ${context}`); return; } // ESRCH means the group is already gone, not a signal failure.
    console.error(`CodexProgress: failed to send ${signal} during ${context}: ${String(error)}`);
  }
}
async function waitForChild(child: ChildProcessWithoutNullStreams): Promise<ExitInfo> {
  // Bounded by the subprocess timeout and helper signal handlers.
  return await new Promise<ExitInfo>((resolve) => {
    child.once("error", (error: Error) => resolve({ code: null, signal: null, error }));
    child.once("exit", (code: number | null, signal: NodeJS.Signals | null) => resolve({ code, signal }));
  });
}
async function readFinalMessage(finalFile: string): Promise<string> {
  if (!existsSync(finalFile) && !isSymlink(finalFile)) return "";
  // Only a regular file is the final message; a symlink would copy some other file into the result line.
  if (!isRegularFile(finalFile)) { console.error(`CodexProgress: final file ${finalFile} is not a regular file; not reading it`); return ""; }
  return await readFile(finalFile, "utf8"); // Local final artifact read is intentionally unbounded.
}
/** What the child said, one line, for the routing surfaces (LifeOS Advisor ISA ISC-7). */
function summaryOf(finalMessage: string): string | undefined { try { return summarize(finalMessage); } catch { return undefined; } }
function formatFinalLine(input: FinalInput): string {
  return JSON.stringify({ verdict: input.verdict, exit_code: input.exitCode, events_file: input.eventsFile, final_file: input.finalFile, duration_ms: input.durationMs, final_message: input.finalMessage, model: input.model, observed_model: input.observed ?? null, ...(input.partial ? { partial: true } : {}), ...(input.reason ? { reason: input.reason } : {}), ...(checksStatus(input.checks) ? { checks_status: checksStatus(input.checks) } : {}), ...(input.account ? { account: input.account } : {}), ...(input.limited ? { limited: input.limited } : {}), ...(input.checks?.length ? { checks: input.checks } : {}), co_authored_by: input.runner === "claude" ? `Co-Authored-By: ${input.observed ?? input.model} <noreply@anthropic.com>` : coAuthorTrailer(input.model) });
}
/** Output tokens across every `turn.completed` event codex --json wrote to the run's events file; 0 when none. */
export function codexOutputTokens(eventsFile: string, fromByte = 0): number {
  let total = 0;
  const text = eventsSince(eventsFile, fromByte); // this run's lines only: a reused slug never adds an earlier run (ISC-15)
  for (const line of text.split("\n")) {
    if (!line.includes("turn.completed")) continue;
    try { const e = JSON.parse(line) as { type?: string; usage?: { output_tokens?: number } }; if (e.type === "turn.completed") total += Number(e.usage?.output_tokens ?? 0) || 0; } catch { /* a torn line */ }
  }
  return total;
}

/** The model a Claude Code run reported in its init event (stream-json), or null. Reads only. */
export function claudeObservedModel(eventsFile: string): string | null {
  let text = "";
  try { text = readFileSync(eventsFile, "utf8"); } catch { return null; }
  for (const line of text.split("\n")) {
    if (!line.includes('"init"')) continue;
    try { const e = JSON.parse(line) as { type?: string; subtype?: string; model?: string }; if (e.type === "system" && e.subtype === "init" && typeof e.model === "string") return /^claude-[a-z0-9.-]{1,60}(\[1m\])?$/.test(e.model) ? e.model : null; } catch { /* not JSON */ }
  }
  return null;
}

/** USD for one brokered call from LifeOS's own price tables, or null when the model has no priced row. */
function brokerCost(priceFor: typeof import("./Overage").priceFor, provider: string, model: string | null, input: number | null, output: number | null): number | null {
  if (!model || input === null || output === null) return null;
  const vendor = provider === "anthropic" || /^anthropic\//.test(model) || /^claude-/.test(model) ? "anthropic" : provider === "openai" || /^openai\//.test(model) ? "openai" : null;
  const p = vendor ? priceFor(vendor, model.replace(/^(anthropic|openai)\//, "")) : null;
  return p ? Math.round(((input * p.input + output * p.output) / 1e6) * 1e6) / 1e6 : null;
}

/** A fresh dispatch and a retry after a limit must both check quarantine independently of the usage cache. */
async function pickRunAccount(pool: import("../FLEET/lib/accounts").AccountsState, host: string, lane: import("../FLEET/lib/accounts").PoolLane, refreshFailed: boolean) {
  const A = await import("../FLEET/lib/accounts");
  if (host !== A.MAC || lane !== "codex") return A.pickAccount(pool, host, lane, Date.now(), { refreshFailed });
  const { codexQuarantines } = await import("../FLEET/lib/codex-refresh");
  const slugs = pool.accounts.filter(r => r.host === host && r.lane === lane).map(r => r.slug);
  const quarantined = codexQuarantines(slugs.length ? slugs : ["default"]);
  const inFlight = (await import("../FLEET/lib/credentials")).codexInFlight();
  return A.pickAccount(pool, host, lane, Date.now(), { refreshFailed, inFlight, quarantined });
}

type Recovery = import("../FLEET/lib/run-record").Recovery;

export async function reattach(id: string): Promise<number> {
  const { findRun } = await import("../FLEET/lib/run-record");
  const recovery = findRun(lifeosPath("MEMORY", "WORK"), id);
  const { settings, host, cwd, build, staged } = recovery.record;
  const { loadRoster } = await import("../FLEET/lib/roster");
  const box = loadRoster().machines.find(m => m.name === host);
  if (!box || box.self || box.os !== "linux" || box.ssh !== recovery.record.ssh) throw new Error("original Linux host is no longer enrolled");
  const args = parseArgs([`--slug=${recovery.slug}`, `--cwd=${cwd}`, `--host=${host}`, `--agent=${settings.agent}`,
    `--model=${settings.model}`, `--reasoning-effort=${settings.effort}`, `--runner=${staged.runner}`,
    `--timeout-ms=${settings.timeoutMs}`, `--net=${settings.net}`, build ? "--sandbox=workspace-write" : "--sandbox=read-only",
    ...(settings.verifyReverse ? ["--verify-reverse=" + settings.verifyReverse] : []),
    ...(settings.checkBase ? ["--check-base=" + settings.checkBase] : []),
    ...(settings.verifyVite ? ["--verify-vite=" + JSON.stringify(settings.verifyVite)] : []),
    ...(settings.oomRetry ? ["--oom-retry"] : []), ...(staged.git ? ["--worktree"] : []), ...(settings.broker ? ["--broker=" + settings.broker.join(",")] : [])]);
  return main([], { ...recovery, args: { ...args, lane: settings.lane, parkId: settings.parkId } });
}

/** `deadRun`: the id of this agent's previous run on the slug, which status found dead, so its record no longer blocks the launch. */
export default async function main(argv: string[], recovery?: Recovery & { args: Args }, deadRun?: string): Promise<number> {
  let resultFile: string | null = null; // set once the slug dir is confined; every exit after that leaves a result a waiter can read
  let binding: RunBinding | null = null;
  // Brokered calls neither written nor spooled. A process can run main more than once.
  let brokerRowsLost = recovery?.record.brokerRowsLost ?? 0;
  let emitted = false;
  function finish(line: string, file = resultFile): boolean {
    // A hard-exit timer can race normal completion while both await the same broker drain.
    if (emitted) return false;
    const stamped = stampBinding(line, binding, brokerRowsLost);
    emitted = true;
    console.log(stamped);
    if (!file) return false;
    try {
      writeResult(file, stamped);
      return true;
    } catch (error: unknown) {
      if (error instanceof InvariantViolation) throw error;
      console.error(`CodexProgress: failed to write the result file: ${String(error)}`);
      return false;
    }
  }
  const startMs = Date.now();
  let parkId: string | undefined, completed: string | undefined;
  let launched = false;
  let setClaimBudget: ((id: string, budget: number) => void) | undefined;
  let releaseHost: (() => void) | undefined;
  let runLock: ReturnType<typeof import("../FLEET/lib/run-record").lockRun> | undefined;
  let log: ReturnType<typeof import("../FLEET/lib/run-record").eventLog> | undefined;
  let saved = recovery?.record;
  let record = saved;
  let pendingRemoteCleanup: (() => Promise<void>) | null = null;
  let activeBroker: ReturnType<typeof import("../FLEET/lib/broker").startBroker> | undefined;
  let draining: Promise<void> | undefined;
  const stopBroker = async () => {
    if (!activeBroker) return;
    activeBroker.stop();
    draining ??= activeBroker.drain().then(cutOff => {
      if (cutOff) console.error(`CodexProgress: broker drain timed out with ${cutOff} unfinished handlers or writes`);
    });
    await draining;
  };
  const hardExit = (reason: string) => {
    void stopBroker().finally(() => {
      try { finish(JSON.stringify({ verdict: "error", reason })); }
      finally { process.exit(1); }
    });
  };
  try {
    // A saved option (for example a schema path) may no longer parse at resume time.
    const flag = argv.findIndex(a => a === "--park-id" || a.startsWith("--park-id="));
    const resumeId = flag < 0 ? undefined : argv[flag]!.split("=")[1] ?? argv[flag + 1];
    if (resumeId && /^[A-Za-z0-9._-]{1,160}$/.test(resumeId)) {
      const { ownsPark } = await import("../FLEET/lib/accounts");
      if (!ownsPark(resumeId)) throw new Error(`no active claim for park ${resumeId}`);
      parkId = resumeId;
    }
    const args = recovery?.args ?? parseArgs(argv);
    if (saved) parkId = args.parkId;
    binding = saved ? saved.binding : runBinding(args.slug, args.agent, startMs);
    // The slug dir is confined before anything is written or deleted through it. A refused
    // dir leaves no result file: the line goes to stdout only, never through the path that was refused.
    let slugDir: string;
    try { slugDir = confinedSlugDir(args.slug); } catch (error: unknown) {
      if (!(error instanceof UnsafeDestinationError)) throw error;
      finish(JSON.stringify({ verdict: "refused", reason: error.message }), null); return 2;
    }
    const paths = runFiles(slugDir, args.agent);
    // Own this agent's paths before even clearing stale output. A losing launch can only report to stdout.
    const records = await import("../FLEET/lib/run-record");
    runLock = records.lockRun(slugDir, args.agent, recovery, recovery ? undefined : deadRun);
    saved = record = recovery?.record;
    // lockRun rereads the record in case another coordinator advanced it since findRun.
    brokerRowsLost = saved?.brokerRowsLost ?? 0;
    const retryResult = (id: string) => join(slugDir, `fleet-${id}-result.json`);
    async function releasePublished(r: import("../FLEET/lib/run-record").RunRecord) {
      if (!r.published || !runLock) throw new Error("cannot release an unpublished Fleet run");
      const fleet = await import("../FLEET/lib/worker");
      await fleet.cleanup({ host: { name: r.host, ssh: r.ssh }, id: r.runId });
      clearStale(paths.pidFile);
      clearStale(runLock.path);
      if (r.published.retryPark) {
        releaseHost?.();
        runLock.release();
        const A = await import("../FLEET/lib/accounts");
        const queued = A.parkedRuns().find(p => p.id === r.published?.retryPark);
        if (queued) A.resumePark(queued);
      }
    }
    if (saved?.published) {
      // Cleanup may have completed on the box just before SSH or this coordinator died.
      const file = saved.published.retryPark ? retryResult(saved.runId) : paths.resultFile;
      if (!isRegularFile(file)) throw new Error("published Fleet result missing");
      const line = readFileSync(file, "utf8");
      if (Bun.SHA256.hash(line, "hex") !== saved.published.digest) throw new Error("published Fleet result changed");
      if (saved.collected?.limited) parkId = undefined;
      await releasePublished(saved);
      console.log(line.trimEnd());
      completed = saved.published.verdict;
      return completed === "success" ? 0 : 1;
    }
    if (!saved) {
      resultFile = paths.resultFile;
      clearStale(paths.resultFile);
      clearStale(paths.finalFile);
    }
    // Before anything else runs: a run with the wrong write root must never start, and the refusal is a result line a waiter reads.
    const workDir = resolveWorkDir(args.cwd, args.sandbox);
    if (workDir.ok === false) { finish(JSON.stringify({ verdict: "refused", reason: workDir.reason })); return 2; }
    const startCommit = saved ? saved.startCommit : baseCommit(workDir.dir);
    const netNo = netRefusal(args.net, args.codexHome, args.host);
    if (netNo) { finish(JSON.stringify({ verdict: "refused", reason: netNo })); return 2; }
    // Fleet ISA F11: --host runs the codex child on a fleet machine; this process still owns the run's files and record.
    // Fleet ISA ISC-128: a Claude Code run happens only on a fleet machine; Claude Code is never started nested here.
    if (args.runner === "claude" && !args.cwd) { finish(JSON.stringify({ verdict: "refused", reason: "a Claude Code worker needs --cwd: only a named task folder travels" })); return 2; }
    if (args.runner === "claude" && !args.host) { finish(JSON.stringify({ verdict: "refused", reason: "a Claude Code worker runs only on a fleet machine; pass --host <machine|auto>" })); return 2; }
    const fleet = args.host ? await import("../FLEET/lib/worker") : null;
    let remote: { staged: import("../FLEET/lib/worker").CollectSource; sessionsHome: string; checks?: import("../FLEET/lib/repo").CheckSpec[] } | null = null;
    let picked: import("../FLEET/lib/worker").HostPick | null = null;
    let git: import("../FLEET/lib/repo").GitSource | undefined;
    let packageCaps = saved?.packageCaps ?? (saved?.packagePrefix && !args.oomRetry ? saved.caps : undefined);
    let packagePrefix = saved?.packagePrefix, packageSize = saved?.packageSize;
    if (fleet) {
      const priv = fleet.privateTreeRefusal(workDir.dir);
      if (saved && (workDir.dir !== saved.cwd || priv)) throw new Error("Fleet task directory changed or is private");
      if (priv) { finish(JSON.stringify({ verdict: "refused", reason: priv })); return 2; }
    }
    if (fleet && args.worktree && (!saved || saved.staging)) {
      // --worktree: the run starts in the box's own worktree of this checkout's HEAD.
      // Resolve the package before reserving room. Interrupted staging already owns its original cap and host.
      try {
        const g = (await import("../FLEET/lib/repo")).gitSource(workDir.dir);
        if (!g.ok) throw new Error(`--worktree: ${g.why}`);
        git = { ...g.src, ...(args.checkBase && { checkBase: args.checkBase }) };
        if (saved?.staged.git && git.base !== saved.staged.git.base) throw new Error("checkout changed during Fleet staging");
        if (!saved) packageSize = g.packageSize;
        if (!saved && g.packageCap) {
          packageCaps = g.packageCap.caps;
          packagePrefix = g.packageCap.prefix;
        }
      } catch (error) {
        if (saved) throw error;
        finish(JSON.stringify({ verdict: "unavailable", reason: error instanceof Error ? error.message : String(error) }));
        return 2;
      }
    }
    let caps = saved?.caps ?? packageCaps;
    async function reserveWorker(want: string) {
      // Fleet ISA ISC-246: the pick and its lease happen in one step, so a run that starts a moment later counts this one.
      const { reserveHost, releaseLease } = await import("../FLEET/lib/leases");
      const reserved = await reserveHost(want, { ...placementOptions(args), repoKey: git?.key,
        exclusive: args.oomRetry, size: packageSize, packageCaps });
      if (reserved.ok && reserved.lease) {
        const leaseId = reserved.lease.id;
        releaseHost = function release() {
          try { releaseLease(leaseId); } catch { /* the next read drops a lease whose holder is gone */ }
          process.off("exit", release);
          releaseHost = undefined;
        };
        process.once("exit", releaseHost);
      }
      // Fleet ISA ISC-1121: this session's status line shows the machine and the lane while the run lives.
      // Display only: a failure here never stops the run. The row goes when this process exits (use.ts holds it until then).
      if (reserved.ok) { try { const { beginUse } = await import("../FLEET/lib/use"); const { lifeosDir } = await import("../FLEET/lib/roster"); beginUse({ root: lifeosDir(), host: reserved.host.name, kind: "worker", label: `${args.slug}/${args.agent.toLowerCase()}` }); } catch { /* the status line simply shows no row */ } }
      return reserved;
    }
    if (fleet && saved) {
      const host = { name: saved.host, ssh: saved.ssh };
      remote = { staged: { ...saved.staged, host, id: saved.runId }, checks: saved.checks,
        sessionsHome: join(codexHomesRoot(), `${args.agent.toLowerCase()}-${saved.host}`) };
      if (saved.staging) {
        if (!saved.caps) throw new Error("incomplete Fleet staging record");
        const reservation = await reserveWorker(saved.host);
        if (!reservation.ok) throw new Error(reservation.reason);
        picked = { ok: true, host, why: "resuming interrupted staging" };
      } else launched = true;
    } else if (fleet && args.host) {
      picked = await reserveWorker(args.host);
      if (!picked.ok) { finish(JSON.stringify({ verdict: "unavailable", reason: picked.reason })); return 2; }
    }
    const home = homeDir(), codexPath = fleet ? "codex" : preflightCodex(home);
    if (!codexPath) { finish('{"verdict":"unavailable","reason":"codex CLI not found (looked in ~/.bun/bin, ~/.local/bin, /opt/homebrew/bin, /usr/local/bin and on PATH)"}'); return 2; }
    const vendor = vendorOf(args.model), morph = vendor === "morph";
    const vendorSecret = vendor ? vendorApiKey(vendor)?.trim() : undefined;
    if (vendor && !saved && !vendorSecret) { finish(JSON.stringify({ verdict: "unavailable", reason: `${vendorKeyName(vendor)} not in the environment or the install .env` })); return 2; }
    const briefFile = runLock.path + ".brief";
    if (saved?.staging && !isRegularFile(briefFile)) throw new Error("missing staging brief");
    const asked = saved?.staging ? readFileSync(briefFile, "utf8") : saved ? "" : await readPrompt(args.prompt);
    if (saved?.staging && Buffer.byteLength(asked) !== saved.promptBytes) throw new Error("incomplete staging brief");
    if (!saved && asked.length === 0) throw new Error("no prompt provided; pass --prompt or pipe stdin data");
    const prompt = saved ? asked : withAgentCard(asked, { remote: Boolean(args.host) });
    if (!saved && args.host && (fleet?.textHoldsSecret(Buffer.from(asked)) || VENDOR_IDS.some(id => { const key = vendorApiKey(id)?.trim(); return key && asked.includes(key); }))) {
      finish(JSON.stringify({ verdict: "refused", reason: "credential-shaped brief refused" })); return 2;
    }
    const fleetRunId = saved?.runId ?? `${args.slug}-${args.agent.toLowerCase()}-${process.pid}-${crypto.randomUUID().slice(0, 8)}`.slice(-120); // two coordinators can share a pid
    // Morph uses the same park/resume queue, but its allowance belongs to the broker. SubQ bills prepaid credit and
    // publishes no allowance to read, so its runs take no pool account.
    const poolLane = fleet && !saved && picked?.ok && vendor !== "subq" ? (morph ? "morph" : args.runner ?? "codex") : null;
    // held: whether the account's sign-in is the Mac's (FLEET/lib/credentials.ts) or the box's own.
    let account: { lane: import("../FLEET/lib/accounts").PoolLane; slug: string; why: string; held: "mac" | "box" } | null = null;
    if (saved && morph) {
      account = { lane: "morph", slug: "ultra", why: "reattached", held: "mac" };
    } else if (saved?.account) {
      const lane = saved.staged.runner ?? "codex";
      const C = await import("../FLEET/lib/credentials");
      // The source fixed at the pick; only a record from before it was kept reads today's inventory.
      account = { lane, slug: saved.account, why: "reattached", held: saved.accountHeld ?? (C.heldOnMac(lane, saved.account) ? "mac" : "box") };
      // A reattached run is still spending its Mac-held Codex login, until this reattach finishes it.
      if (lane === "codex" && account.held === "mac") {
        const slug = saved.account, run = saved.runId;
        C.markCodexInFlight(slug, run);
        process.once("exit", () => { if (!record || record.published) C.clearCodexInFlight(slug, run); });
      }
    }
    const parkEntry = {
      id: args.parkId ?? saved?.runId ?? `${args.slug}-${args.agent.toLowerCase()}-${crypto.randomUUID()}`.slice(-160),
      entry: import.meta.path, argv: parkedArgv(args), cwd: process.cwd(), prompt: asked, timeoutMs: args.timeoutMs, checkBudgetMs: checkBudgetMs(saved?.checks),
    };
    if (poolLane && picked?.ok) {
      const A = await import("../FLEET/lib/accounts");
      const C = await import("../FLEET/lib/credentials");
      setClaimBudget = A.setClaimBudget;
      // The Mac's accounts serve every box when it holds any for the lane; otherwise the box's own sign-ins.
      const where = C.poolHost(picked.host.name, poolLane);
      let pool = A.loadAccounts();
      let refreshFailed = false;
      if (poolLane === "morph") {
        // Local runs also spend this allowance. Refresh it alone before dispatch.
        const reading = await C.readMorphAccount(vendorSecret!);
        pool = A.updateAccounts(st => A.mergeReadings(st, where, [reading], Date.now(), "morph"));
      } else if (A.needsRefresh(pool, where, poolLane)) {
        const r = await C.readPool(where).catch(() => null);
        if (r?.ok) pool = A.updateAccounts((st) => A.mergeReadings(st, where, r.rows));
        else refreshFailed = true;
      }
      const ap = await pickRunAccount(pool, where, poolLane, refreshFailed);
      if (!ap.ok) {
        const rec = A.park({ wakeAt: ap.wakeAt, reason: ap.why, host: where, lane: poolLane, ...parkEntry }, undefined, Date.now(), args.parkId ? process.ppid : undefined);
        finish(JSON.stringify({ verdict: "parked", reason: ap.why, wake_at: ap.wakeAt, park_id: rec.id, resume: "bun ~/.claude/LIFEOS/FLEET/Fleet.ts resume" })); return 2;
      }
      account = { lane: poolLane, slug: ap.slug, why: ap.why, held: where === C.MAC ? "mac" : "box" };
    }
    // A Mac-held account's token or Codex login rides only the run's spec (FLEET/lib/credentials.ts); never logged. A
    // restaged run needs it as much as a new one: a Mac-held account never falls back to a box sign-in.
    const sendsSpec = !saved || !!saved.staging;
    const macCodex = account?.lane === "codex" && account.held === "mac";
    // Fixed when the login is lent and kept with the run, so every renewal it is given is checked against the account that left.
    const lentAccountId = macCodex && account ? saved?.accountId ?? (await import("../FLEET/lib/credentials")).codexAccountId(account.slug) ?? undefined : undefined;
    // A Codex login goes out fresh and without its refresh token (FLEET/lib/codex-refresh.ts).
    const lent = sendsSpec && account?.held === "mac" && account.lane !== "morph" ? await (await import("../FLEET/lib/credentials")).credentialFor(account.lane, account.slug, lentAccountId) : null;
    if (lent && !lent.ok) {
      if (saved) throw new Error(`${lent.why}; the staged run waits for it and never signs in with the box's own`);
      finish(JSON.stringify({ verdict: "unavailable", reason: lent.why })); return 2;
    }
    const credential = lent?.ok ? lent.credential : null;
    /** Marks this run as spending its Mac-held Codex login, once the login can leave for the box. The mark goes with this
     *  process, unless a Linux run lives on in its unit (its record unpublished) for a reattach to finish. */
    const spendLogin = async (run: string) => {
      if (!macCodex || !account) return;
      const C = await import("../FLEET/lib/credentials"), slug = account.slug;
      C.markCodexInFlight(slug, run);
      process.once("exit", () => { if (!record || record.published) C.clearCodexInFlight(slug, run); });
    };
    const state: RunState = { startMs: saved?.startMs ?? Date.now(), childAlive: true, timedOut: false, interrupted: false }, ring: RingEntry[] = [];
    if (!saved) reapStaleCodex(paths.pidFile);
    let eventsStart = 0; // where this run's lines begin in the slug's events file
    try { eventsStart = statSync(paths.eventsFile).size; } catch (_error: unknown) { /* no earlier run on this slug */ }
    if (saved) eventsStart = saved.eventsStart;
    else stampResolvedModel(paths.eventsFile, args.model, args.agent);
    let child: ChildProcessWithoutNullStreams | undefined;
    let launch: string[] | undefined, transport: import("../FLEET/lib/types").Transport | undefined;
    let codexHome: string | null = null;
    let localRunTmp: string | null = null; // a local run's own temp folder, which its closing turn uses too
    let forward: import("../FLEET/lib/unit").BrokerForward | undefined;
    const source = git ?? saved?.staged.git;
    const servers = fleet && args.runner === "claude"
      ? (await import("../FLEET/lib/repo")).repoMcpServers(workDir.dir, source) : [];
    const mcp = claudeMcp(servers, source?.base ?? startCommit, !!(caps || source || (picked?.ok && picked.host.linux)));
    async function connectBroker(box: import("../FLEET/lib/worker").WorkerHost, runId: string) {
      // A Mac-held Codex run gets one too, with no provider: its supervisor asks it for the login (/codex-login).
      if (!fleet || (!args.broker?.length && !macCodex && !vendor && !mcp.routes.length)) return;
      if (vendor && !vendorSecret) throw new Error(`the Coordinator has no ${vendorName(vendor)} key for this run`);
      const host = box.name;
      // Staging can outlast the agent budget. Only supervisors staged before
      // rotating ports need the original fixed port and coordinator deadline.
      const legacy = saved && !saved.staging && !saved.brokerVersion ? saved : undefined;
      const expiresAt = legacy ? legacy.brokerExpiresAt ?? legacy.startMs + args.timeoutMs
        : caps ? () => fleet.brokerDeadline(box, runId, args.timeoutMs) : Date.now() + args.timeoutMs;
      if (typeof expiresAt === "number" && expiresAt <= Date.now()) return;
      const previous = saved?.brokerPort;
      function freshPort(last?: number) {
        let port = 20000 + Math.floor(Math.random() * 40000);
        while (port === previous || port === last) port = port === 59999 ? 20000 : port + 1;
        return port;
      }
      const boxPort = legacy?.brokerPort ?? freshPort();
      if (args.broker?.length && args.runner !== "claude") throw new Error("--broker runs only on Claude lanes: Codex runs on a box have no network");
      const { startBroker } = await import("../FLEET/lib/broker");
      const { priceFor } = await import("./Overage");
      const { append: replayAppend } = await import("../REPLAY/index");
      const providers = (vendor ? [vendor] : args.broker ?? []) as import("../FLEET/lib/broker").ProviderId[];
      const cfGatewayKey = providers.some(p => p === "cf-gateway" || p === "cf-ai-run")
        ? process.env.FLEET_CF_GATEWAY_KEY_NAME?.trim() : undefined;
      const keys: Record<string, string | undefined> = vendor ? { [vendorKeyName(vendor)]: vendorSecret }
        : (await import("./lib/EnvKeys")).envKeys([
          ...(providers.length || macCodex ? ["GEMINI_API_KEY", "GOOGLE_API_KEY", "CF_API_TOKEN", "OPENAI_API_KEY_OPTIN", "ANTHROPIC_API_KEY_LIFEOS", "CF_ACCOUNT_ID"] : []),
          ...(cfGatewayKey ? [cfGatewayKey] : []),
          ...mcp.routes.map(s => s.key),
        ]);
      const lentSlug = macCodex ? account?.slug : undefined;
      const b = startBroker({ run: runId, providers, expiresAt, mcpServers: mcp.routes,
        keyFor: (n) => keys[n], cfAccount: keys.CF_ACCOUNT_ID, cfGatewayKey,
        codexLogin: lentSlug ? async ({ observed, force }) => {
          const got = await (await import("../FLEET/lib/codex-refresh")).codexAccess(lentSlug, { observed, force, expectedAccount: lentAccountId });
          const line = `${JSON.stringify({ type: "fleet.account.login", host, lane: "codex", account: lentSlug, outcome: got.ok ? (got.rotated ? "rotated" : "lent") : "refused", ...(got.ok ? {} : { why: got.why }), ts: new Date().toISOString() })}\n`;
          if (log) log.local(line);
          else appendFileNoFollow(paths.eventsFile, line);
          return got;
        } : undefined,
        // Charge the attempt durably before dispatch. A SIGKILL leaves the charge
        // in place, and only a recorded or spooled Replay row earns it back.
        onAttempt: caps ? () => {
          if (!record || !runLock || !log) throw new Error("missing Fleet broker checkpoint");
          const next = brokerRowsLost + 1;
          records.saveRun(runLock.path, { ...record, brokerRowsLost: next });
          record.brokerRowsLost = brokerRowsLost = next;
        } : undefined,
        onCall: (c, attempted) => {
          let cost_usd: number | null = null;
          try { cost_usd = brokerCost(priceFor, c.provider, c.model, c.input_tokens, c.output_tokens); } catch { /* unpriced */ }
          try {
            const result = replayAppend({ writer: "tool:CodexProgress", stream: "fleet-broker", kind: c.refused ? "refused" : "call", ref: args.slug, title: `${c.provider} ${c.model ?? "?"} ${c.status} on ${host}`, data: { ...c, host, cost_usd } });
            if (result.ok || "spooled" in result) {
              if (attempted) brokerRowsLost--;
            } else {
              if (!attempted) brokerRowsLost++;
              console.error("CodexProgress: broker row refused by Replay; counted in broker_rows_lost");
            }
          } catch (e) {
            if (!attempted) brokerRowsLost++;
            console.error(`CodexProgress: broker row not recorded: ${String(e)}`);
          }
          // log.local checkpoints the count with the event cursor. During staging there is no log yet.
          if (record && record.brokerRowsLost !== brokerRowsLost) {
            record.brokerRowsLost = brokerRowsLost;
            if (!log) records.saveRun(runLock!.path, record);
          }
          const line = `${JSON.stringify({ type: "fleet.broker.call", ...c, cost_usd, ts: new Date().toISOString() })}\n`;
          if (log) log.local(line);
          else appendFileNoFollow(paths.eventsFile, line);
        } });
      activeBroker = b;
      process.once("exit", b.stop);
      if (caps && !legacy) {
        let last: number | undefined;
        forward = { macPort: b.port, nextPort() {
          last = last === undefined ? boxPort : freshPort(last);
          if (record && record.brokerPort !== last) {
            record.brokerPort = last;
            records.saveRun(runLock!.path, record);
          }
          return last;
        } };
      } else transport = fleet.forwardTransport(boxPort, b.port);
      const line = `${JSON.stringify({ type: "fleet.broker.started", providers, ts: new Date().toISOString() })}\n`;
      if (log) log.local(line);
      else appendFileNoFollow(paths.eventsFile, line);
      return { port: boxPort, grant: b.grant, cfAccount: mcp.routes.some(s => s.key === "CF_ACCOUNT_ID") ? undefined : keys.CF_ACCOUNT_ID };
    }
    if (fleet && picked?.ok) {
      const id = fleetRunId;
      // A build in a registered repo's worktree gets that repo's checks, which the box runs itself after the agent.
      const g = git;
      const build = await remoteBuildSpec({ host: picked.host, git, id }, {
        verifyVite: g && args.verifyVite?.length ? { packageDir: g.sub, dirs: args.verifyVite } : undefined,
        model: args.model, effort: args.effort, sandbox: args.sandbox, net: args.net, title: `${args.agent} · ${args.slug}`,
        ...(!vendor && account ? { account: account.slug, ...(account.held === "mac" ? { accountHeld: "mac" as const } : {}) } : {}),
        ...(credential ? { credential } : {}),
      }, args.timeoutMs, !!args.verifyVite);
      let staged: import("../FLEET/lib/worker").Staged;
      try {
        if (!saved && picked.host.linux) {
          const { runCaps } = await import("../FLEET/lib/run-caps");
          const { caps: hostCaps, machine } = picked.host.linux;
          caps = runCaps(packageCaps ?? hostCaps, machine, args.oomRetry);
        }
        if (caps && !saved) {
          if (fleet.textHoldsSecret(Buffer.from(prompt))) throw new Error("credential-shaped brief refused");
          writeFileNoFollow(briefFile, prompt, { mode: 0o600, durable: true });
          const staging = records.runRecordFor({ host: picked.host, id, runner: args.runner, git, shipped: [], stayed: [], bytes: 0 }, args,
            { cwd: workDir.dir, build: args.sandbox === "workspace-write", caps, packageCaps, packagePrefix, packageSize, staging: true, stagingOwner: crypto.randomUUID(), account: account?.slug, accountHeld: account?.held, accountId: lentAccountId, binding,
              startMs: state.startMs, startCommit, eventsStart, promptBytes: Buffer.byteLength(prompt),
              parkOwner: parkId ? process.ppid : undefined, localBytes: statSync(paths.eventsFile).size });
          records.saveRun(runLock!.path, staging);
          record = staging;
          // From here the record can send the login to the box.
          await spendLogin(id);
          parkEntry.id = args.parkId ?? id;
          resultFile = null;
        }
        staged = await fleet.stage({
          onToolchain: note => {
            console.error(`CodexProgress: ${note}`);
            appendFileNoFollow(paths.eventsFile, JSON.stringify({ type: "fleet.worker.toolchain", runId: id, note, ts: new Date().toISOString() }) + "\n");
          },
          unit: !!caps, verify: !!args.verifyVite, verifyReverse: args.verifyReverse, stagingOwner: record?.stagingOwner, host: picked.host, id, cwd: workDir.dir, prompt: mcp.brief + checkBrief(build.checks) + prompt, runner: args.runner ?? "codex", git, account: account?.slug, macHeld: !!vendor || account?.held === "mac" });
        remote = { staged, sessionsHome: join(codexHomesRoot(), `${args.agent.toLowerCase()}-${picked.host.name}`) };
        const f = fleet, s = staged;
        if (!caps) pendingRemoteCleanup = () => f.cleanup({ host: s.host, id: s.id });
      } catch (error: unknown) {
        if (record) throw error;
        finish(JSON.stringify({ verdict: "unavailable", reason: `staging on ${picked.host.name} failed: ${error instanceof Error ? error.message : String(error)}` })); return 2;
      }
      runLock!.updateHost(staged.host.name);
      appendFileNoFollow(paths.eventsFile, `${JSON.stringify({ type: "fleet.worker.placed",
        ...(caps ? { runId: id, caps, caps_source: args.oomRetry ? "oom-retry" : packagePrefix ? `package:${packagePrefix}` : "machine" } : {}),
        host: picked.host.name, why: picked.why, account: account?.slug ?? null, account_held: account?.held ?? null, account_why: account?.why ?? null, sent_files: remote.staged.shipped.length, sent_bytes: remote.staged.bytes, kept_here: remote.staged.stayed, ts: new Date().toISOString() })}\n`);
      parkEntry.checkBudgetMs = checkBudgetMs(build.checks);
      if (parkId) setClaimBudget?.(parkId, parkEntry.checkBudgetMs);
      const brokerSpec = await connectBroker(staged.host, id);
      const spec = { ...build, ...(brokerSpec ? { broker: brokerSpec } : {}), ...(mcp.endpoints.length ? { mcpServers: mcp.endpoints } : {}) };
      remote.checks = spec.checks;
      if (caps) {
        const { unitArgv } = await import("../FLEET/lib/unit");
        const unitSpec = { ...spec, agentMs: args.timeoutMs, runId: id };
        launch = unitArgv(id, unitSpec, parkEntry.checkBudgetMs, caps);
        await fleet.writeSpec(staged.host, id, unitSpec, caps);
        record = records.runRecordFor(staged, args, { caps, packageCaps, packagePrefix, packageSize, brokerRowsLost, brokerPort: brokerSpec?.port, brokerVersion: brokerSpec ? 2 : undefined, cwd: workDir.dir, build: args.sandbox === "workspace-write",
          checks: remote.checks, account: account?.slug, accountHeld: account?.held, accountId: lentAccountId, binding, startMs: state.startMs, startCommit, eventsStart,
          promptBytes: Buffer.byteLength(prompt), parkOwner: parkId ? saved?.parkOwner ?? process.ppid : undefined, localBytes: statSync(paths.eventsFile).size });
        records.saveRun(runLock!.path, record);
        clearStale(briefFile);
        log = records.eventLog(paths.eventsFile, runLock!.path, record);
      } else {
        await spendLogin(id);
        child = await fleet.spawnRemote(staged, spec, transport) as unknown as ChildProcessWithoutNullStreams;
        pendingRemoteCleanup = null;
        launched = !!child.pid;
        activeBroker?.revokeOnExit(child);
      }
    } else if (saved) {
      clearStale(briefFile);
      log = records.eventLog(paths.eventsFile, runLock!.path, saved);
      if ((saved.settings.broker?.length || macCodex || vendor || (saved.brokerPort && mcp.routes.length)) && !saved.streamEnded) {
        if (saved.brokerPort) await connectBroker({ name: saved.host, ssh: saved.ssh }, saved.runId);
        else console.error("CodexProgress: this older run has no recorded broker port, following without a broker");
      }
    } else {
      codexHome = args.codexHome === "isolated" ? await buildIsolatedCodexHome(home, args.agent) : null;
      // ISC-1007: the home was just cleared; a config file that is there all the same could allow the proxy a domain.
      if (args.net === "local" && (codexHome === null || existsSync(join(codexHome, "config.toml")))) { finish(JSON.stringify({ verdict: "refused", reason: "a --net local run found a config file in its codex home" })); return 2; }
      // Every run gets one private temp folder, which goes when this process does. It is the one place a read-only run
      // can write (ISC-148); a build writes its task folder too, and its temp folder is its own, so it cannot touch
      // the files of a read-only run that is going on beside it (ISC-1008).
      const root = codexRunTmpRoot(), runTmp = realpathSync(makeRunDir(root));
      invariant(dirname(runTmp) === realpathSync(root) && /^run-[A-Za-z0-9]+$/.test(basename(runTmp)), `run temp folder ${runTmp} is not a run folder under ${root}`);
      process.once("exit", () => { try { closeRunHome(runTmp, "", root); } catch { /* the next run's sweep removes it */ } });
      localRunTmp = runTmp;
      // ISC-1009: the profile is checked in force before the run starts on it.
      let unsafe: string | null;
      let checked: string[] | undefined;
      try {
        const writable = extraWritableDirs(workDir.dir, args.sandbox);
        checked = permissionArgs({ sandbox: args.sandbox, home, runTmp, workDir: workDir.dir, writeDirs: writable, net: args.net, codexHome });
        unsafe = profileRefusal(codexPath, checked, codexSpawnEnv(process.env, codexHome, runTmp),
          { cwd: workDir.dir, ...profileCanaries({ sandbox: args.sandbox, home, workDir: workDir.dir, writable: [runTmp, ...writable], codexHome }) });
      } catch (error: unknown) { unsafe = error instanceof Error ? error.message : String(error); }
      if (unsafe) { finish(JSON.stringify({ verdict: "refused", reason: unsafe })); return 2; }
      child = spawnCodex(codexPath, args, paths.finalFile, prompt, codexHome, workDir.dir, runTmp, checked);
    }
    if (child) writePidFile(paths.pidFile, child.pid);
    // Herdr agents row: a Worker.ts leg is a background shell process the plugin roster never sees, so the
    // helper names itself on the pane. A wrapper leg (LIFEOS_DISPATCH_ID set) is already listed as a delegate.
    // The exit handler covers the hard-exit paths too; a SIGKILL is pruned by pid at the next report.
    if (!(process.env.LIFEOS_DISPATCH_ID ?? "").trim()) {
      reportHerdrWorker(agentLaneTag(args.agent, laneLabel(args.model)));
      process.once("exit", () => { reportHerdrWorker(null); });
    }
    let stderrTail = "", closed = false;
    let stdoutError: Error | null = null, remoteFault: string | null = null;
    let exitInfo: ExitInfo;
    if (child) {
      const stderrDone = new Promise<void>(resolve => {
        child.stderr.once("end", resolve);
        child.stderr.once("close", resolve);
      });
      child.stderr.pipe(process.stderr);
      child.stderr.on("data", (b: Buffer) => { stderrTail = (stderrTail + b.toString()).slice(-2000); });
      // A local Codex run keeps a little of its limit for one closing turn.
      const split = localRunTmp && args.runner !== "claude" ? wrapUpPlan(args.timeoutMs) : null;
      const cleanupPoller = startProgressPoller(ring, args);
      const timeoutControl = wireTimeout(child, state, args, cleanupPoller, split?.mainMs ?? args.timeoutMs + checkBudgetMs(remote?.checks));
      const signalControl = wireSignals(child, state, timeoutControl, cleanupPoller, () => hardExit("Child did not exit after a stop signal"));
      const cleanupWatchdog = startOrphanWatchdog(child, state, cleanupPoller, () => hardExit("Parent process died and the child did not exit"));
      const stdoutTask = wireStdout(child, paths.eventsFile, ring, args, state).catch((error: unknown) => { stdoutError = error instanceof Error ? error : new Error(String(error)); console.error(`CodexProgress: stdout wiring failed: ${String(error)}`); sendChildSignal(child, "SIGTERM", "stdout failure"); });
      exitInfo = await waitForChild(child);
      state.childAlive = false; timeoutControl.clearNaturalExit(); cleanupPoller(); cleanupWatchdog();
      // A process the run left behind can hold the child's stdout open after codex has gone. The drain waits five seconds,
      // then that group is killed and the pipe closed, so the helper always reaches its result.
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      const drained = await Promise.race([Promise.all([stdoutTask, stderrDone]).then(() => true), new Promise<boolean>((resolve) => { drainTimer = setTimeout(() => resolve(false), 5000); })]);
      if (drainTimer) clearTimeout(drainTimer);
      if (!drained) {
        console.error("CodexProgress: output stayed open after codex exited; killing what the run left behind");
        sendChildSignal(child, "SIGKILL", "output held open after exit"); child.stdout.destroy(); child.stderr.destroy();
        await Promise.race([stdoutTask, new Promise((resolve) => setTimeout(resolve, 1000))]);
      }
      signalControl.clear();
      // Through the closing turn a signal is noted, never fatal: the helper still writes its result and says what stopped it.
      const noteSignal = (): void => { state.interrupted = true; };
      for (const s of STOP_SIGNALS) process.on(s, noteSignal);
      // A turn that ended well just as the stop fired is a finished run, not one that ran out of time.
      if (state.timedOut && localRunTmp && exitInfo.code === 0 && isRegularFile(paths.finalFile) && readFileSync(paths.finalFile, "utf8").trim().length > 0) state.timedOut = false;
      if (state.timedOut && split && localRunTmp && !state.interrupted) {
        const threadId = state.threadId ?? null;
        if (threadId) {
          try { closed = await wrapUpCodex(codexPath, args, threadId, paths, workDir.dir, codexHome, localRunTmp, () => Math.min(split.wrapMs, closingLimitMs(state.startMs, args.timeoutMs)), state); }
          catch (error: unknown) { if (error instanceof InvariantViolation) throw error; console.error(`CodexProgress: the closing turn failed: ${String(error)}`); }
        }
      }
      // The pid file stays through the closing turn, so a waiter never sees a run with neither a helper nor a result.
      try { unlinkSync(paths.pidFile); } catch (_error: unknown) { /* already gone */ }
      for (const s of STOP_SIGNALS) process.off(s, noteSignal);
    } else {
      if (!remote || !log || !runLock || !record) throw new Error("Linux run has no event log");
      const { followUnit, unitArgv } = await import("../FLEET/lib/unit");
      const note = eventObserver(ring, args, state), poller = startProgressPoller(ring, args);
      const sink = log, { id, host } = remote.staged;
      writeFileNoFollow(paths.pidFile, JSON.stringify({ wrapperPid: process.pid, runId: id }), { mode: 0o600 });
      pendingRemoteCleanup = null;
      launched = true;
      // A stop signal ends only this coordinator; the unit keeps running on the box.
      const detach = async (reason: string) => {
        await stopBroker();
        // No result file: the run lives on in its unit and reattach writes the result.
        finish(JSON.stringify({ verdict: "detached", reason, reattach: `bun ~/.claude/LIFEOS/FLEET/Fleet.ts reattach ${id}` }), null);
      };
      const onSignal = (s: NodeJS.Signals) => {
        void detach(`coordinator got ${s}`).finally(() => process.exit(1));
      };
      for (const s of STOP_SIGNALS) process.on(s, onSignal);
      try {
        const append = (bytes: Buffer, synthetic?: boolean) => {
          sink.remote(bytes, synthetic);
          for (const line of bytes.toString().split("\n")) if (line) note(line);
        };
        let end = await followUnit(host, id, sink.start, append, launch, transport, activeBroker?.grant, forward);
        if (end.neverLaunched && saved && !launch && record.caps && !record.relaunched && !sink.start && !record.streamEnded) {
          const reservation = await reserveWorker(host.name);
          if (!reservation.ok) throw new Error(reservation.reason);
          // Lost acknowledgements only follow. Explicit reattach gets one submission after proving absence.
          if (record.settings.broker?.length && !record.brokerVersion) {
            // Only a proven unsubmitted unit can safely replace its staged supervisor.
            if (!fleet || !record.brokerPort) throw new Error("cannot relaunch a legacy unit without a staged broker port");
            await stopBroker();
            if (activeBroker) process.off("exit", activeBroker.stop);
            activeBroker = undefined;
            draining = undefined;
            transport = undefined;
            await fleet.stageClaudeSupervisor(host, id);
            record.brokerVersion = 2;
            delete record.brokerExpiresAt;
            await connectBroker(host, id);
          }
          if ((record.settings.broker?.length || vendor) && !activeBroker) throw new Error("cannot relaunch without a Fleet broker");
          const retry = unitArgv(id, { model: args.model, effort: args.effort, sandbox: args.sandbox, agentMs: args.timeoutMs },
            checkBudgetMs(record.checks), record.caps);
          record.relaunched = true;
          records.saveRun(runLock.path, record);
          console.error(`Fleet unit ${id} never launched, retrying once`);
          end = await followUnit(host, id, 0, append, retry, transport, activeBroker?.grant, forward);
        }
        if (end.neverLaunched) throw new Error(`Fleet unit ${id} never launched${record.relaunched ? " (relaunch exhausted)" : ""}`);
        sink.end(end.endBytes);
        remoteFault = end.fault ?? null;
        stderrTail = end.stderrTail;
        if (stderrTail) console.error(stderrTail);
        exitInfo = { code: end.code, signal: null };
      } catch (error) {
        console.error(`CodexProgress: ${error}. Run fleet reattach ${id} to continue.`);
        await detach(String(error));
        return 1;
      } finally {
        for (const s of STOP_SIGNALS) process.off(s, onSignal);
        poller();
      }
    }
    const durationMs = Date.now() - state.startMs;
    void sendNotify(args.pulseUrl, { message: `${args.agent}: codex complete (${durationMs}ms, exit ${exitInfo.code})`, voice_enabled: false, agent: args.agent, slug: args.slug });
    if (exitInfo.error) console.error(`CodexProgress: codex spawn failed: ${exitInfo.error.message}`);
    let accountLimited = false, collected = false;
    if (fleet && remote) {
      // The box enforces the agent's own deadline when checks extend the run; that counts as this run timing out.
      await stopBroker();
      const events = eventsSince(paths.eventsFile, eventsStart);
      if (!remoteFault && events.includes(`{"type":"fleet.agent.timeout","run":${JSON.stringify(remote.staged.id)}}`)) state.timedOut = true;
      const limitOutput = !remoteFault && (account || vendor) && launched ? { events, stderrTail, resultDir: slugDir, noAccount: !account } : undefined;
      try {
        if (saved && account && limitOutput && (await import("../FLEET/lib/accounts")).limitHit(stderrTail, events, saved.staged.runner)) {
          parkEntry.prompt = await fleet.recoverBrief(remote.staged.host, remote.staged.id, saved.promptBytes);
        }
        if (record?.collected) {
          accountLimited = record.collected.limited;
          state.timedOut = record.collected.timedOut;
          remoteFault ??= record.collected.fault;
          codexHome = record.collected.sessionsDir;
        } else {
          const got = await fleet.collect({ staged: remote.staged, cwd: workDir.dir, limitOutput, events,
            loginExpiredDir: remoteFault === "login-expired" && args.sandbox === "workspace-write" ? slugDir : undefined,
            partialDir: args.sandbox === "workspace-write" ? slugDir : undefined,
            build: !remoteFault && !exitInfo.signal && args.sandbox === "workspace-write" && !state.timedOut && !state.interrupted, sessionsHome: remote.sessionsHome });
          accountLimited = !!got.limited;
          if (!remoteFault && got.agentTimedOut) state.timedOut = true;
          if (got.signal) remoteFault ??= `Fleet runner killed by ${got.signal}`;
          if (got.final) writeFileNoFollow(paths.finalFile, got.final, { durable: true });
          // fleet quality --checkout names this run as a commit's builder only when this patch, on the base, is that commit.
          if (got.patch && (got.patch.length || args.checkBase)) {
            writeFileNoFollow(paths.resultFile.replace(/-result\.json$/, "-run.patch"), got.patch, { durable: true });
          }
          if (got.sessionsDir) codexHome = got.sessionsDir;
          if (record) {
            record.collected = { limited: accountLimited, timedOut: state.timedOut, sessionsDir: codexHome, fault: remoteFault };
            records.saveRun(runLock!.path, record);
          }
          appendFileNoFollow(paths.eventsFile, `${JSON.stringify({ type: "fleet.worker.collected", host: remote.staged.host.name, changed: got.changed, removed: got.removed, skipped: got.skipped, ts: new Date().toISOString() })}\n`);
        }
        collected = true;
      } catch (error: unknown) {
        if (record) throw error;
        if (limitOutput) {
          const { limitHit } = await import("../FLEET/lib/accounts");
          accountLimited ||= limitHit(stderrTail, events, args.runner);
        }
        if (error instanceof InvariantViolation) throw error;
        const failure = `collecting from ${remote.staged.host.name} failed: ${error instanceof Error ? error.message : String(error)}`;
        remoteFault = remoteFault ? `${remoteFault}. ${failure}` : failure;
        console.error(`CodexProgress: ${remoteFault}`);
        console.error(`CodexProgress: retaining ${remote.staged.id} on ${remote.staged.host.name}`);
      }
    }
    const finalMessage = await readFinalMessage(paths.finalFile);
    const verdict: "success" | "error" | "timeout" = state.timedOut ? "timeout" : exitInfo.code === 0 && !accountLimited && !stdoutError && !exitInfo.error && !state.interrupted && !remoteFault ? "success" : "error";
    const exitCode = verdict === "timeout" ? null : exitInfo.code;
    // A run stopped by its account's limit is never a failure to report. The account is marked out until its reset,
    // and the run goes back to the start on the next account.
    let limited: Record<string, unknown> | undefined, retryPark: string | undefined;
    if (account && remote && verdict === "error" && accountLimited) {
      // A retry keeps the original unit open even if parking or launching the next attempt fails.
      parkId = undefined;
      const A = await import("../FLEET/lib/accounts");
      const C = await import("../FLEET/lib/credentials");
      try {
        const host = remote.staged.host.name, lane = account.lane, slug = account.slug;
        // Readings and the exhausted mark are keyed by account: a Mac-held one is out on every box at once.
        const where = account.held === "mac" ? C.MAC : host;
        const r = await C.readPool(where).catch(() => null);
        const seen = r?.ok ? r.rows.find((x) => x.lane === lane && x.slug === slug) : undefined;
        const full = seen ? A.blockingReset(seen) : null;
        const pool = A.updateAccounts((st) => { if (r?.ok) A.mergeReadings(st, where, r.rows); A.markExhausted(st, { host: where, lane, slug }, full, "hit its limit in a run"); });
        const next = await pickRunAccount(pool, where, lane, !r?.ok);
        if (!record) { releaseHost?.(); runLock?.release(); }
        const existing = record && A.parkedRuns().find(p => p.id === parkEntry.id && !p.claim);
        const rec = existing || A.park({ wakeAt: next.ok ? null : next.wakeAt, reason: `${slug} hit its limit; ${next.why}`, host: where, lane, ...parkEntry }, undefined, Date.now(), args.parkId ? saved?.parkOwner ?? process.ppid : undefined);
        // A Linux retry must not compete with the record or publish this attempt to the next run's waiter.
        if (record && next.ok) retryPark = rec.id;
        const pid = !record && next.ok ? A.resumePark(rec) : null;
        limited = { account: slug, park_id: rec.id, ...(pid ? { redispatched_pid: pid, next_account: next.ok ? next.slug : null } : { wake_at: next.ok ? null : next.wakeAt }) };
        appendFileNoFollow(paths.eventsFile, `${JSON.stringify({ type: "fleet.account.limited", host, lane, account: slug, held: account.held, until: full, park_id: rec.id, redispatched: Boolean(pid), ts: new Date().toISOString() })}\n`);
      } catch (error: unknown) { if (record) throw error; console.error(`CodexProgress: parking the limited run failed: ${String(error)}`); }
    }
    const partial = answerIsPartial(verdict, finalMessage, closed);
    // ISC-53: what codex ran on, per process. `forge.model.resolved` is the invocation; this is
    // codex's own session log, bound by the thread id its stdout reported. Never blocks the run.
    let observed: string | null = null;
    if (args.runner === "claude") observed = claudeObservedModel(paths.eventsFile);
    else try {
      // A mounted run writes its rollout under the real ~/.codex; an isolated run under its scratch home.
      const seen = observeRun(paths.eventsFile, codexHome ?? join(homeDir(), ".codex"), eventsStart);
      observed = seen.observed;
      appendFileNoFollow(paths.eventsFile, `${JSON.stringify({ type: "forge.model.observed", model: observed, thread_id: seen.threadId, rollout: seen.rollout, agent: args.agent, ts: new Date().toISOString() })}\n`);
      // ISC-58: the plugin exports LIFEOS_DISPATCH_ID into a wrapper's helper call, so this record binds to its dispatch exactly.
      const dispatchId = (process.env.LIFEOS_DISPATCH_ID ?? "").trim() || undefined;
      appendRun(lifeosPath("MEMORY", "OBSERVABILITY", "codex-runs.jsonl"), runRecord({ startMs: state.startMs, agent: args.agent, slug: args.slug, threadId: seen.threadId, model: args.model, effort: args.effort, observed, verdict, durationMs, dispatchId, summary: summaryOf(finalMessage) || undefined }));
    } catch (error: unknown) { console.error(`CodexProgress: observed-model stamp failed: ${String(error)}`); }
    // The ladder lights this model for the calling session, whether an agent or a direct Worker call started the run.
    recordModelUse(observed ?? args.model, args.runner === "claude" ? 0 : codexOutputTokens(paths.eventsFile, eventsStart), process.env, args.effort);
    // The run's last test, typecheck and lint commands and their exit codes travel with its report.
    let runChecks: import("./lib/WorkerRun").CheckRun[] = [];
    try {
      const lines = readFileSync(paths.eventsFile).subarray(eventsStart).toString("utf8").split("\n");
      // Keep Fleet's evidence even if parsing the agent's reported commands fails.
      if (remote?.checks) runChecks = fleetChecks(lines, remote.staged.id, remote.checks, perPackageChecks(remote.checks)) ?? [];
      runChecks.push(...checkRuns(lines).map(c => ({ ...c, source: "reported" as const })));
    } catch {
      if (remote?.checks && !runChecks.length) runChecks = fleetChecks([], remote.staged.id, remote.checks, perPackageChecks(remote.checks)) ?? [];
    }
    // Router R320: one Replay row per run, so usage, place and outcome are in the one record.
    const recorded = recordWorkerRun({ agent: args.agent, lane: args.lane, runner: args.runner ?? "codex", model: args.model, observed_model: observed, effort: args.effort, sandbox: args.sandbox, slug: args.slug, cwd: workDir.dir, verdict, exit_code: exitCode, duration_ms: durationMs, tokens: args.runner === "claude" ? null : codexTokens(paths.eventsFile, eventsStart), ...(remote ? { host: remote.staged.host.name } : {}), base_commit: startCommit, checks: runChecks, checks_status: checksStatus(runChecks) });
    if (recorded !== "recorded" && !recorded.startsWith("skipped")) console.error(`CodexProgress: worker-run row ${recorded}`);
    const reason = failureReason({ verdict, timeoutMs: args.timeoutMs, partial, interrupted: state.interrupted, durationMs, exitCode, signal: exitInfo.signal, runner: args.runner, remoteFault, spawnError: exitInfo.error?.message ?? null, vendorError: args.runner === "claude" ? null : lastErrorEvent(paths.eventsFile, eventsStart), stdoutError: (stdoutError as Error | null)?.message ?? null, stderrTail });
    const line = formatFinalLine({ verdict, exitCode, eventsFile: paths.eventsFile, finalFile: paths.finalFile, durationMs, finalMessage, model: args.model, observed, runner: args.runner ?? "codex", reason, partial, checks: runChecks, account: account?.slug, limited });
    if (record) {
      if (!record.collected || !runLock || !fleet || !remote) throw new Error("cannot publish an uncollected Fleet run");
      const stamped = stampBinding(line, binding, brokerRowsLost);
      // The re-dispatched run writes this slug's result, so a waiter keeps waiting for it.
      writeResult(retryPark ? retryResult(record.runId) : paths.resultFile, stamped);
      record.published = { verdict, retryPark, digest: Bun.SHA256.hash(stamped + "\n", "hex") };
      records.saveRun(runLock.path, record);
      await fleet.acknowledgeHandback(remote.staged.host, record.runId);
      emitted = true;
      console.log(stamped);
      await releasePublished(record);
    } else {
      if (!finish(line, limited?.redispatched_pid ? retryResult(fleetRunId) : resultFile)) return 1;
      if (fleet && remote && collected) {
        const { host, id } = remote.staged;
        await fleet.acknowledgeHandback(host, id);
        await fleet.cleanup({ host, id });
      }
    }
    completed = verdict;
    return verdict === "success" ? 0 : 1;
  } catch (error: unknown) {
    await stopBroker();
    // A submitted unit may still be running. Only pre-launch failures consume the staging retry.
    // A busy host (another run holds it exclusively, or no room) is capacity, not a staging failure: wait for the next pass.
    const busy = /cannot share an exclusive reservation|has no room for/.test(String(error));
    if (record?.staging && runLock && !busy) {
      const failure = Bun.SHA256.hash(String(error), "hex");
      if (record.stagingFailure === failure) {
        const reason = `Staging on ${record.host} failed twice: ${String(error)}`;
        const result = runFiles(dirname(runLock.path), record.settings.agent).resultFile;
        if (finish(JSON.stringify({ verdict: "error", stagingFailed: true, reason }), result)) {
          const { host, ssh, runId, stagingOwner } = record;
          clearStale(runLock.path);
          clearStale(runLock.path + ".brief");
          record = undefined;
          completed = "error";
          if (stagingOwner) {
            const fleet = await import("../FLEET/lib/worker");
            await fleet.cleanup({ host: { name: host, ssh }, id: runId, stagingOwner })
              .catch(e => console.error(`CodexProgress: cleaning staging failed: ${e}`));
          }
        }
        return 1;
      }
      record.stagingFailure = failure;
      (await import("../FLEET/lib/run-record")).saveRun(runLock.path, record);
    }
    if (record) {
      console.error(`CodexProgress: retaining ${record.runId}: ${String(error)}. Run fleet reattach ${record.runId} to continue.`);
      finish(JSON.stringify({ verdict: "detached", reason: String(error), reattach: `fleet reattach ${record.runId}` }), null);
      return 1;
    }
    if (pendingRemoteCleanup) { const c = pendingRemoteCleanup; pendingRemoteCleanup = null; await c().catch((e: unknown) => console.error(`CodexProgress: cleaning the fleet machine failed: ${String(e)}`)); }
    if (error instanceof InvariantViolation) throw error; // an impossible state fails loud, never as an ordinary error verdict
    console.error(`CodexProgress: ${String(error)}`);
    const verdict = parkId && !launched ? "unavailable" : "error";
    if (finish(JSON.stringify({ verdict, reason: `CodexProgress: ${String(error)}` }))) completed = verdict;
    return 1;
  } finally {
    await stopBroker();
    log?.close();
    runLock?.release();
    if (activeBroker) process.off("exit", activeBroker.stop);
    releaseHost?.();
    if (!launched && !record && !completed) completed = "unavailable";
    if (parkId && completed) (await import("../FLEET/lib/accounts")).finishPark(parkId, completed, undefined, saved?.parkOwner);
  }
}
// No top-level await: the workflow engine bundle reaches this module through a require() (AgenticJudge -> JudgeCall), and Bun refuses a required module with top-level await.
if (import.meta.main) void main(process.argv.slice(2)).then((code) => process.exit(code));
