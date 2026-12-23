/**
 * One Replay row per delegate run (Worker.ts lanes and the helpers the agent wrappers call): which model ran,
 * where, for how long, how it ended and how many tokens it spent. This is the record the fleet and the
 * analytics read, so a run on any machine lands in the one record (Router ISA R320).
 *
 * Stream `worker-run`, owned by this file. Observability never breaks the run it observes: every failure is
 * returned as a string, never thrown, except an InvariantViolation.
 *
 * @version 1.0.0.1
 */
import taskRunner from "../../FLEET/jobs/task-runner.json";
import { hostname } from "node:os";
import { firstSecretShape, redactSecretValues } from "../../../hooks/lib/egress-shapes";
import { readFileSync } from "node:fs";
import { invariant, InvariantViolation } from "../Invariant";

export type Tokens = { input: number; cached_input: number; output: number; reasoning_output?: number };

/** Why a run left the plan or was not served by it: the closed list a worker-run row may carry (Router R449). */
export const REASON_CODES = ["signed-out", "tool-denied", "plan-limit", "model-not-on-plan", "file-too-large", "sandbox", "timeout", "schema-mismatch", "no-answer", "not-installed", "switched-off", "setup-failed", "agy-error", "key-only", "other"] as const;
export type ReasonCode = (typeof REASON_CODES)[number];
export type PlanFailure = { code: ReasonCode; reason: string };

export function keyAllowed(code: ReasonCode): boolean {
  return code === "model-not-on-plan" || code === "file-too-large" || code === "key-only" || code === "switched-off";
}

export function keyBlockedReason({ code, reason }: PlanFailure): string | null {
  return keyAllowed(code) ? null : `[${code}] ${reason}; the key is not used for a model the plan serves`;
}

export type WorkerRun = {
  agent: string;            // Sol, Neon, Astra …
  lane?: string;            // the CROSS_VENDOR key, when the launch named one
  /** agy is the Gemini models on the Antigravity plan (GeminiProgress.ts runAgy, 2026-11-22); gemini is the API-key fallback. */
  runner: "codex" | "gemini" | "agy" | "claude";
  model: string;            // what the run was given
  observed_model?: string | null;
  effort?: string;
  sandbox?: string;         // workspace-write | read-only
  slug: string;
  cwd?: string | null;
  verdict: string;
  exit_code?: number | null;
  duration_ms: number;
  tokens: Tokens | null;    // null when the CLI reported none
  parent_run?: string | null;
  /** The Fleet machine the model ran on when it was not this one (Fleet ISA F11); absent means here. */
  host?: string;
  /** Why a run left the plan for the API key, or why the plan did not serve it (Router R449). */
  reason?: string;
  /** The commit the run's folder sat on when it started; null when the folder is not in a git checkout. */
  base_commit?: string | null;
  /** The last test, typecheck and lint commands the run executed, with exit codes (checkRuns). */
  checks?: CheckRun[];
  /** Fleet's own checks in one word (checksStatus); absent when Fleet ran none. */
  checks_status?: "pass" | "fail" | "unknown" | "partial";
};

/** The HEAD commit of the checkout holding `dir` as a 12-character short hash (Replay refuses a 40-hex run as credential-shaped), or null. Never throws. */
export function baseCommit(dir: string | null | undefined): string | null {
  if (!dir) return null;
  try {
    const r = Bun.spawnSync(["git", "-C", dir, "rev-parse", "--verify", "-q", "HEAD"], { stdout: "pipe", stderr: "ignore", timeout: 5000 });
    const sha = r.exitCode === 0 ? r.stdout.toString().trim() : "";
    return /^[0-9a-f]{40}$/.test(sha) ? sha.slice(0, 12) : null; // --short may print more than 12
  } catch { return null; }
}

const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

/** Token totals across every codex `turn.completed` event in an events file; null when there are none. Pure over the file. */
export function codexTokens(eventsFile: string, fromByte = 0): Tokens | null {
  let text = "";
  // From `fromByte` on: a slug's events file collects every run on it, and a run counts only its own turns (Harness ISA ISC-15).
  try { text = readFileSync(eventsFile).subarray(Math.max(0, fromByte)).toString("utf8"); } catch { return null; }
  let seen = false; const t: Tokens = { input: 0, cached_input: 0, output: 0, reasoning_output: 0 };
  for (const line of text.split("\n")) {
    if (!line.includes("turn.completed")) continue;
    try {
      const e = JSON.parse(line) as { type?: string; usage?: Record<string, unknown> };
      if (e.type !== "turn.completed" || !e.usage) continue;
      seen = true;
      t.input += count(e.usage.input_tokens); t.cached_input += count(e.usage.cached_input_tokens);
      t.output += count(e.usage.output_tokens); t.reasoning_output! += count(e.usage.reasoning_output_tokens);
    } catch { /* a torn line */ }
  }
  return seen ? t : null;
}

/** Token totals from the Gemini CLI's `-o json` stats for one model; null when it printed none. Pure. */
export function geminiTokens(stats: unknown, model: string): Tokens | null {
  const t = (stats as { models?: Record<string, { tokens?: Record<string, unknown> }> } | undefined)?.models?.[model]?.tokens;
  if (!t) return null;
  return { input: count(t.prompt), cached_input: count(t.cached), output: count(t.candidates) + count(t.thoughts), reasoning_output: count(t.thoughts) };
}

/** The usage from one generateContent response. Output includes the thinking share. */
export function geminiApiTokens(usage: unknown): Tokens | null {
  if (!usage || typeof usage !== "object") return null;
  const t = usage as Record<string, unknown>;
  return { input: count(t.promptTokenCount), cached_input: count(t.cachedContentTokenCount), output: count(t.candidatesTokenCount) + count(t.thoughtsTokenCount), reasoning_output: count(t.thoughtsTokenCount) };
}

/** Sum the usage reported by two turns or continuation hops. */
export function addTokens(a: Tokens | null, b: Tokens | null): Tokens | null {
  if (!a || !b) return a ?? b;
  return { input: a.input + b.input, cached_input: a.cached_input + b.cached_input, output: a.output + b.output, reasoning_output: (a.reasoning_output ?? 0) + (b.reasoning_output ?? 0) };
}

/** The short machine name this run executed on ("desktop", "studio"). Pure over the OS. */
export const machine = (): string => hostname().split(".")[0]!.toLowerCase();

/** The Replay input for one run. Pure. */
export function workerRunRow(run: WorkerRun, env: Record<string, string | undefined> = process.env, host = run.host ?? machine()) {
  invariant(typeof run.agent === "string" && run.agent.length > 0 && run.agent.length <= 64, "a worker run names its agent");
  invariant(typeof run.slug === "string" && run.slug.length > 0 && run.slug.length <= 200, "a worker run names its slug");
  invariant(Number.isFinite(run.duration_ms) && run.duration_ms >= 0, "duration is a non-negative number");
  invariant(run.reason === undefined || (REASON_CODES as readonly string[]).includes(run.reason), "a worker run's reason is one of REASON_CODES, never free text");
  const session = env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID || undefined;
  return {
    writer: `tool:${run.runner === "codex" || run.runner === "claude" ? "CodexProgress" : "GeminiProgress"}`,
    stream: "worker-run", kind: run.verdict, session, ref: run.slug,
    title: `${run.agent} ${run.verdict} on ${host} in ${Math.round(run.duration_ms / 1000)}s`,
    data: { ...run, host, parent_run: run.parent_run ?? env.LIFEOS_PARENT_RUN_ID ?? null },
  };
}

/** Append one run to the record. Returns "recorded", "spooled: …", "refused: …" or "unavailable: …"; never throws for an operational failure. */
export function recordWorkerRun(run: WorkerRun, env: Record<string, string | undefined> = process.env): string {
  if (env === process.env && env.NODE_ENV === "test" && !env.STATVS_DIR) return "skipped: test without an isolated record";
  try {
    const row = workerRunRow(run, env);
    // Lazy, as CommitOwn does: a broken record never stops a worker from starting.
    const { append } = require("../../REPLAY/index") as typeof import("../../REPLAY/index");
    const r = append(row);
    if (r.ok) return "recorded";
    return "spooled" in r ? `spooled: ${(r as { reason?: string }).reason ?? ""}` : `refused: ${(r as { refused: string }).refused}`;
  } catch (e) {
    if (e instanceof InvariantViolation) throw e;
    return `unavailable: ${e instanceof Error ? e.message : String(e)}`;
  }
}

/** What Fleet's base rerun of a failed check found (BaseRerun on the box): the files it reran and those failing there too. */
export type BaseRerun = { commit: string; files: string[]; outcome: string; failing: string[]; ms: number } | { skipped: string };
/** What Fleet's head rerun found (HeadRerun on the box): the files that passed alone on the base, rerun alone on the change. */
export type HeadRerun = { files: string[]; outcome: string; failing: string[]; ms: number } | { skipped: string };
/**
 * One check. A failed one keeps its output `tail` and the test files it named (`failing`); `preexisting` names the
 * failing files that failed on the base commit too, and `base_rerun` what that rerun found or why none ran. `flaky`
 * names the failing files that passed alone on the base and on the change, and `head_rerun` what that rerun found.
 */
export type CheckRun = { kind: "test" | "typecheck" | "lint" | "build"; command: string; exit: number | null; source?: "fleet" | "reported"; outcome?: string; partial?: boolean;
  tail?: string; changed_scripts?: string[]; failing?: string[]; preexisting?: string[]; flaky?: string[]; base_rerun?: BaseRerun; head_rerun?: HeadRerun; test_data?: string };

// The record refuses a credential shape or a 40+ hex run and would drop the whole row.
const recordable = (text: string): string => redactSecretValues(text).replace(/[0-9a-fA-F]{40,}/g, (h) => h.slice(0, 12));
const paths = (v: unknown): string[] | undefined =>
  Array.isArray(v) && v.length && v.every((p) => typeof p === "string") ? (v as string[]).slice(0, 100).map((p) => recordable(p.slice(0, 300))) : undefined;

function baseRerun(v: unknown): BaseRerun | undefined {
  if (!v || typeof v !== "object") return undefined;
  const r = v as Record<string, unknown>;
  if (typeof r.skipped === "string") return { skipped: recordable(r.skipped.slice(0, 300)) };
  if (typeof r.commit !== "string" || typeof r.outcome !== "string" || typeof r.ms !== "number") return undefined;
  return { commit: r.commit.slice(0, 12), files: paths(r.files) ?? [], outcome: r.outcome, failing: paths(r.failing) ?? [], ms: r.ms };
}

function headRerun(v: unknown): HeadRerun | undefined {
  if (!v || typeof v !== "object") return undefined;
  const r = v as Record<string, unknown>;
  if (typeof r.skipped === "string") return { skipped: recordable(r.skipped.slice(0, 300)) };
  if (typeof r.outcome !== "string" || typeof r.ms !== "number") return undefined;
  return { files: paths(r.files) ?? [], outcome: r.outcome, failing: paths(r.failing) ?? [], ms: r.ms };
}

/**
 * The checks Fleet ran itself after the agent, from this run's own `fleet.check` events (one per finished
 * check, so a run cut short keeps what it had), or null when nothing was configured and nothing came back. Events from
 * another run sharing the log are ignored by run id, and a configured check with no result reads `lost`, never pass. Pure.
 */
export function fleetChecks(lines: string[], runId?: string, configured: { kind: CheckRun["kind"]; script: string }[] = [], requireFinal = false): CheckRun[] | null {
  const got = new Map<string, CheckRun>();
  let completed = false;
  const take = (c: { applicable?: unknown; dir?: unknown; partial?: unknown; kind?: unknown; script?: unknown; outcome?: unknown; exit?: unknown; tail?: unknown; changedScripts?: unknown; failing?: unknown; preexisting?: unknown; flaky?: unknown; baseRerun?: unknown; headRerun?: unknown; testData?: unknown }) => {
    if (!(c.kind === "test" || c.kind === "typecheck" || c.kind === "lint" || c.kind === "build") || typeof c.script !== "string" || typeof c.outcome !== "string") return;
    const name = typeof c.dir === "string" ? `${c.script} @ ${c.dir}` : c.script;
    const changed_scripts = paths(c.changedScripts);
    const failing = paths(c.failing), preexisting = paths(c.preexisting), flaky = paths(c.flaky), rerun = baseRerun(c.baseRerun), again = headRerun(c.headRerun);
    const failed = c.outcome === "fail" || c.outcome === "timeout" || !!preexisting || !!flaky;
    got.set(name, { kind: c.kind, command: `fleet-check ${name}`, ...(c.partial === true && { partial: true }), exit: c.outcome === "pass" ? 0 : typeof c.exit === "number" && c.exit !== 0 ? c.exit : null, source: "fleet", outcome: c.outcome === "skipped" && c.applicable === false ? "not-applicable" : c.outcome,
      ...(failed && typeof c.tail === "string" && c.tail && { tail: recordable(c.tail.slice(-3000)) }),
      ...(changed_scripts && { changed_scripts }),
      ...(failing && { failing }), ...(preexisting && { preexisting }), ...(flaky && { flaky }), ...(rerun && { base_rerun: rerun }), ...(again && { head_rerun: again }),
      ...(typeof c.testData === "string" && { test_data: recordable(c.testData.slice(0, 64)) }) });
  };
  for (const line of lines) {
    if (!line.includes('"fleet.check')) continue;
    let e: { type?: string; run?: unknown; check?: unknown; checks?: unknown }; try { e = JSON.parse(line); } catch { continue; }
    if (runId !== undefined && e.run !== runId) continue;
    if (e.type === "fleet.check" && e.check && typeof e.check === "object") take(e.check as Record<string, unknown>);
    else if (e.type === "fleet.checks" && Array.isArray(e.checks)) {
      for (const c of e.checks) take(c);
      completed = true;
    }
  }
  if (!requireFinal) for (const c of configured) if (!got.has(c.script)) got.set(c.script, { kind: c.kind, command: `fleet-check ${c.script}`, exit: null, source: "fleet", outcome: "lost" });
  if (requireFinal && (!completed || !got.size)) got.set("verification", {
    kind: "test", command: "fleet-check verification", exit: null, source: "fleet", outcome: "lost",
  });
  if (!got.size) return null;
  const order = configured.map((c) => c.script);
  return [...got.values()].sort((a, b) => (order.indexOf(a.command.slice(12)) + 1 || 1e9) - (order.indexOf(b.command.slice(12)) + 1 || 1e9));
}

/** One word for Fleet's own checks: fail if any failed or timed out, unknown if any did not run cleanly, pass only when all passed. */
export function checksStatus(checks: CheckRun[] | undefined): "pass" | "fail" | "unknown" | "partial" | undefined {
  const mine = (checks ?? []).filter((c) => c.source === "fleet");
  if (!mine.length) return undefined;
  if (mine.some((c) => c.outcome === "fail" || c.outcome === "timeout")) return "fail";
  if (mine.some(c => c.outcome !== "pass" && c.outcome !== "partial" && c.outcome !== "not-applicable")) return "unknown";
  return mine.some(c => c.partial || c.outcome === "partial") ? "partial" : "pass";
}
// Matched only as the program a command segment runs, so a name inside an echo, a path or a string never counts.
const taskName = taskRunner.command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const LEAD = String.raw`^(?:\w+=\S*\s+)*(?:(?:npx|bunx|exec|time|command)\s+)*`;
const CHECK_KINDS: [CheckRun["kind"], RegExp][] = [
  ["typecheck", new RegExp(LEAD + String.raw`(?:tsc|vue-tsc|svelte-check|${taskName}\s+(?:run\s+)?(?:typecheck|check-types|type-check)|(?:npm|bun|pnpm|yarn)\s+(?:run\s+)?(?:typecheck|check-types|type-check))\b`)],
  ["lint", new RegExp(LEAD + String.raw`(?:eslint|oxlint|stylelint|biome\s+(?:check|lint)|${taskName}\s+(?:run\s+)?lint|(?:npm|bun|pnpm|yarn)\s+(?:run\s+)?lint)\b`)],
  ["test", new RegExp(LEAD + String.raw`(?:vitest|jest|mocha|playwright\s+test|bun\s+test|${taskName}\s+(?:run\s+)?test|(?:npm|bun|pnpm|yarn)\s+(?:run\s+)?test)\b`)],
];
/**
 * The last test, typecheck and lint command a run executed, read from its event lines: Claude
 * stream-json Bash calls and codex command_execution items. Every check in a compound command (; || && | & or more
 * lines) gets null, since the shell's status belongs to the control flow; only a check run alone, or "cd <dir> && <check>"
 * that exited 0, keeps its exit code. A Claude error result with no "Exit code N" gives null, never a guessed code. A command
 * holding a credential shape is withheld, since this list is printed and stored. Pure.
 */
const STRICT = new RegExp(String.raw`^(?:\w+=[\w./:-]*\s+)*(?:(?:npx|bunx)\s+)?(?:vitest(?:\s+run)?|jest|tsc|eslint|bun\s+test|${taskName}\s+run\s+[\w:-]+|(?:npm|bun|pnpm|yarn)\s+(?:run\s+)?(?:test|lint|typecheck|check-types|type-check))(?:\s+(?:--?[A-Za-z][\w-]*(?:=[\w@./:,*-]+)?|[\w@./:,*-]+))*$`);
export function checkRuns(lines: string[]): CheckRun[] {
  const pending = new Map<string, string>(), last = new Map<CheckRun["kind"], CheckRun>();
  const note = (command: string, exit: number | null) => {
    const bare = command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''");
    const masked = /\|\|\s*(true|:)\b|;\s*(true|:)\s*$/.test(bare);
    const parts = bare.replace(/\d*[<>]&\d*-?|&>>?/g, " ").split(/(&&|\|\||;|\||&|\n)/);
    const shown = firstSecretShape(command) ? "[withheld: credential-shaped]" : command.slice(0, 300);
    for (let i = 0; i < parts.length; i += 2) {
      const seg = parts[i].trim().replace(/^\(+/, "");
      // Which checks a segment touches: a task runner invocation names its tasks (anywhere before `--`), else the first check command.
      const taskList = new RegExp(LEAD + String.raw`${taskName}\s+(?:run\s+)?(.*)`).exec(seg.split(/\s--(?=\s|$)/)[0]);
      const tasks = taskList ? taskList[1].split(/[\s<>|&;]+/).filter((t) => /^[\w:-]+$/.test(t)) : [];
      const kinds = new Set<CheckRun["kind"]>(tasks.flatMap((t) => (/^(?:typecheck|check-types|type-check)$/.test(t) ? ["typecheck"] : t === "lint" || t === "test" ? [t] : [])));
      if (!taskList) { const first = CHECK_KINDS.find(([, re]) => re.test(seg))?.[0]; if (first) kinds.add(first); }
      if (!kinds.size) continue;
      // Fail closed: an exit code counts only for one plain check the parser fully reads,
      // with no forwarded args, redirection, help, graph or dry run. Anything else touched is recorded as unknown.
      const alone = parts.every((p, j) => (j % 2 === 1 ? p !== "&" : j === i || !p.trim()));
      const cdThen = exit === 0 && i === 2 && parts[1] === "&&" && parts.length === 3 && /^cd\s/.test(parts[0].trim());
      const plain = (kinds.size === 1 || exit === 0) && STRICT.test(seg) && !/(?:^|\s)(?:-h|--help|--graph|--dry(?:-run)?)(?:[=\s]|$)/.test(seg);
      const known = !masked && (alone || cdThen) && plain;
      for (const kind of kinds) last.set(kind, { kind, command: shown, exit: known ? exit : null });
    }
  };
  for (const line of lines) {
    let e: any; try { e = JSON.parse(line); } catch { continue; }
    if (e?.type === "item.completed" && e.item?.type === "command_execution" && typeof e.item.command === "string") {
      const inner = /^\/bin\/(?:ba|z)?sh -l?c '([\s\S]*)'$/.exec(e.item.command)?.[1] ?? e.item.command;
      note(inner, typeof e.item.exit_code === "number" ? e.item.exit_code : null);
      continue;
    }
    for (const c of Array.isArray(e?.message?.content) ? e.message.content : []) {
      if (c?.type === "tool_use" && c.name === "Bash" && typeof c.input?.command === "string") pending.set(c.id, c.input.command);
      if (c?.type === "tool_result" && pending.has(c.tool_use_id)) {
        const text = typeof c.content === "string" ? c.content : Array.isArray(c.content) ? c.content.map((x: any) => x?.text ?? "").join("") : "";
        const m = /Exit code (\d+)/.exec(text);
        note(pending.get(c.tool_use_id)!, c.is_error ? (m ? Number(m[1]) : null) : 0);
        pending.delete(c.tool_use_id);
      }
    }
  }
  return (["test", "typecheck", "lint"] as const).flatMap((k) => (last.has(k) ? [last.get(k)!] : []));
}
