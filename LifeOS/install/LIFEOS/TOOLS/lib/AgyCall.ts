/**
 * @version 1.0.0.1
 * AgyCall — one Gemini call on the Antigravity plan, for every LifeOS tool that reads, watches, listens, judges or
 * searches with Gemini (Router ISA F36). {{PRINCIPAL_NAME}}, 2026-11-23
 *
 * It runs Antigravity's CLI (agy) headless under the same Seatbelt policy as the Neon worker (GeminiProgress.ts
 * agyProfile, read-only), in a fresh scratch directory holding clones of the caller's files, with the workers' own
 * signed-in home (lib/AgyHome.ts). agy's read_file takes text, images, audio and video, and its search_web searches the
 * web (both measured 2026-11-23), so a vision judge, a video watch, a transcript pass and a grounded question all fit.
 *
 * A refusal comes back with its code and reason. The caller checks the code before using the key. A call leaves a
 * worker-run row, runner `agy` on the plan and `gemini` on the key (noteKeyCall),
 * so "is anything still on the key" is one Replay query. What only the key can do (image generation, the Gemini API's
 * own model listing, benches that measure the API model itself) never comes here.
 *
 * Tests: a bun test run (NODE_ENV=test) and LIFEOS_AGY_OFF=1 never start agy; the caller's key path runs as before.
 */
import { spawn } from "node:child_process";
import { constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { agyBin, agyHome, closeRunHome, makeRunHome, reportSignedOut, signInFile, signedInLaunch } from "./AgyHome";
import { agyProfile, agyEnv, darwinUserCacheDir } from "./AgySandbox";
import { agyNotServed, fitsSchemaShape, hasAnswer, parseAgyJson } from "./AgyOutput";
import { recordWorkerRun, type PlanFailure, type ReasonCode, type Tokens, type WorkerRun } from "./WorkerRun";
import { notServed, planCatalog, planModelFor } from "./AgyCatalog";
import { planWithRetry } from "./WrapUp";
import { InvariantViolation } from "../Invariant";

export type AgyLevel = "low" | "medium" | "high" | "xhigh";

/**
 * The plan's model id for an API model at a level, from the plan's own model list (`agy models`, lib/AgyCatalog.ts): the
 * nearest level the plan serves, or null for a model it does not serve. With no list (the ask failed) it guesses the asked
 * level, as before. The table that stood here (2026-11-23) went stale when Google made Argon and 3.8 Flash
 * Enterprise-only (Harness model usage ISA ISC-1). Pure.
 */
export function agyModelFor(apiModel: string, level: AgyLevel = "medium", planIds: readonly string[] | null = null): string | null {
  return planModelFor(apiModel, level, planIds)?.id ?? null;
}

export interface AgyCallInput {
  /** The tool asking, for the record (GeminiWatch, JudgeCall …). */
  caller: string;
  /** The API model the caller would have used; mapped to the plan's id. */
  model: string;
  level?: AgyLevel;
  prompt: string;
  /** Instructions that would have been the system instruction. */
  system?: string;
  /** Local files the model must read (images, audio, video, text); each is cloned into the scratch directory. */
  files?: string[];
  /** A JSON schema the final answer must follow (agy --json-schema). */
  schema?: object;
  /** The model may search the web (search_web) and should name its sources. */
  search?: boolean;
  /**
   * The task is a text protocol of its own (a bench's tool calls written as JSON), so the prompt carries only the
   * instructions and the task, with no file, search or "do not change any file" lines that the task could read as its own
   * rules (Gauntlet ISC-544, 2026-11-23: under those lines Neon's Ship replay read and searched to the step cap and wrote
   * no code). agy still runs read-only in an empty folder.
   */
  textProtocol?: boolean;
  timeoutMs?: number;
  /** Aborting it stops agy and rejects the call, as an aborted fetch would; it never falls back to the key. */
  signal?: AbortSignal;
}

/**
 * A prompt longer than this goes to agy on stdin as one stream-json message instead of on the command line, because
 * macOS refuses an argument list over about 1 MB (2026-11-23: Gauntlet Ship transcripts failed with E2BIG on the argv).
 */
export const ARGV_PROMPT_LIMIT = 100_000;
/** The one stream-json line agy reads from stdin for a prompt (`--input-format stream-json`). Pure. */
export const stdinMessage = (prompt: string): string => JSON.stringify({ event: "user", message: { content: prompt } }) + "\n";

export type AgyCallResult =
  | { served: true; text: string; model: string; tokens: Tokens | null; durationMs: number }
  | ({ served: false } & PlanFailure);

/** Whether this process may start agy at all: never under bun test or with LIFEOS_AGY_OFF=1. Pure over env. */
export function agyAllowed(env: Record<string, string | undefined> = process.env): PlanFailure | null {
  if (env.LIFEOS_AGY_OFF === "1") return { code: "switched-off", reason: "the plan is switched off for this process (LIFEOS_AGY_OFF=1)" };
  if (env.NODE_ENV === "test") return { code: "switched-off", reason: "tests never start agy" };
  return null;
}

/** Whether the workers' home holds a sign-in, without reading it. Only a file that is truly absent means none: one that cannot be looked at is a sign-in gone wrong (Router R424). */
export function agyHasSignIn(persistent: string): boolean {
  try { return lstatSync(signInFile(persistent), { throwIfNoEntry: false }) !== undefined; } catch (e) { return (e as NodeJS.ErrnoException).code !== "ENOENT"; }
}

/**
 * agy's session settings for a plan call: no tool is pre-allowed (rc review, 2026-12-07). A plan call reads the files it
 * was handed, which sit in its own task directory, and may search the web; neither needs an allow rule, and headless agy
 * refuses everything else unasked: a shell command, a file written, a file read outside the task directory. The worker
 * runs keep GeminiProgress's AGY_SESSION_SETTINGS, which allows all three because a worker's task needs them; a plan
 * call's does not, so content it reads (a page, a file) cannot have it run commands or read files the Seatbelt policy
 * would still allow. agentMode "" keeps agy's default mode, as the worker settings do.
 *
 * A shell command and a file write are denied outright (Router R448, 2026-12-12). Left to the headless auto-deny, one
 * refused tool ends the whole run SUCCESS with no answer ("no output produced"), and the caller pays the key for the same
 * call: 34 of 74 Hydrogen searches that day, each after the model reached for curl. A deny rule comes back to the model
 * as a tool error and it answers from what it has (measured: two live runs voided without the rule, two served with it).
 * A call handed files keeps its reads, which need no rule inside its own folder. A call handed none (a search, a text
 * judge) denies every read by rule too: live, a search told to read /etc/hosts ended empty under the auto-deny and
 * answered under the rule.
 */
export function agyCallSettings(hasFiles: boolean): string {
  return JSON.stringify({ permissions: { allow: [], deny: ["command(*)", "write_file(*)", ...(hasFiles ? [] : ["read_file(*)"])] }, agentMode: "", useG1Credits: false });
}
/** The settings of a call that was handed files. */
export const AGY_CALL_SETTINGS = agyCallSettings(true);

/** The one prompt agy gets: instructions, the files to read by name, the search rule, then the task. Pure. */
export function agyPrompt(i: Pick<AgyCallInput, "prompt" | "system" | "search" | "textProtocol">, fileNames: string[]): string {
  const parts: string[] = [];
  if (i.textProtocol) {
    if (i.system) parts.push(`Instructions:\n${i.system}`);
    parts.push("Reply in text, in exactly the format the task asks for. Your own tools here see an empty folder and are not part of the task; the task's own tools are the ones it describes, used by writing them in your reply.");
    parts.push(`Task:\n${i.prompt}`);
    return parts.join("\n\n");
  }
  if (i.system) parts.push(`Instructions:\n${i.system}`);
  if (fileNames.length) parts.push(`Read each of these files in the current directory with read_file, in full, before you answer: ${fileNames.join(", ")}. Do not run any command on them; read them.`);
  if (i.search) parts.push("Search the web with search_web as needed, and end your answer with a Sources list of the URLs you used, one per line.");
  else parts.push("Answer from the material given; do not search the web.");
  parts.push("Do not create, change or delete any file. Give your whole answer as your final message.");
  parts.push(`Task:\n${i.prompt}`);
  return parts.join("\n\n");
}

/** The last JSON object in a reply: with --json-schema, agy appends the structured answer after any prose, and the
 *  schema it gets is always an object at the top (a list rides inside one), so a bracket in trailing prose never wins. Pure. */
export function lastJson(text: string): string | null {
  const t = text.trim();
  for (let end = t.length; end > 0; ) {
    const close = t.lastIndexOf("}", end - 1);
    if (close < 0) return null;
    for (let s = t.lastIndexOf("{", close); s >= 0; s = s > 0 ? t.lastIndexOf("{", s - 1) : -1) {
      try { const v = JSON.parse(t.slice(s, close + 1)); if (v && typeof v === "object" && !Array.isArray(v)) return t.slice(s, close + 1); } catch { /* try an earlier opener */ }
    }
    end = close;
  }
  return null;
}

/** A schema call's answer as JSON text: agy's own `structured_output` when it fits the schema's shape, the last JSON object in
 *  the prose only when agy returned no such field, else null (Harness model usage ISA ISC-7). Pure. */
export function schemaAnswer(parsed: { message: string; structured?: unknown }, schema: unknown): string | null {
  if (parsed.structured !== undefined) return fitsSchemaShape(parsed.structured, schema) ? JSON.stringify(parsed.structured) : null;
  return lastJson(parsed.message);
}

/** A Gemini responseSchema (OpenAPI subset, upper-case types) as the JSON Schema agy's --json-schema takes. Pure. */
export function toJsonSchema(s: unknown): unknown {
  if (Array.isArray(s)) return s.map(toJsonSchema);
  if (!s || typeof s !== "object") return s;
  const src = s as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === "type" && typeof v === "string") out[k] = src.nullable === true ? [v.toLowerCase(), "null"] : v.toLowerCase();
    else if (k === "propertyOrdering" || k === "nullable") continue;
    // properties is a map of field names: every name stays, only its schema is converted.
    else if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) out[k] = Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([name, sub]) => [name, toJsonSchema(sub)]));
    else if (k === "enum" && Array.isArray(v) && src.nullable === true) out[k] = [...v, null];
    else out[k] = toJsonSchema(v);
  }
  return out;
}

/** A caller's thinking level (any case, or none) as a plan level; none is the API's own default, high. Pure. */
export function planLevel(level?: string | null): AgyLevel {
  const l = (level ?? "").toLowerCase();
  return l === "low" || l === "minimal" ? "low" : l === "medium" ? "medium" : l === "xhigh" ? "xhigh" : "high";
}

/** Write base64 or raw bytes to files in a fresh scratch directory, for callers that hold media in memory. */
export function scratchFiles(items: { name: string; bytes: Uint8Array }[]): { dir: string; files: string[]; cleanup: () => void } {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "agy-in-"));
  const cleanup = () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* the OS clears it */ } };
  try {
    return { dir, files: items.map((it) => { const p = join(dir, basename(it.name)); writeFileSync(p, it.bytes); return p; }), cleanup };
  } catch (e) { cleanup(); throw e; }
}

/** The caller's list back out of the object a list schema rode in; a bare list the model gave anyway passes as it is. Pure. */
export function unwrapList(json: string, listSchema: boolean): string | null {
  if (!listSchema) return json;
  const v = JSON.parse(json) as unknown;
  if (Array.isArray(v)) return json;
  const items = (v as { items?: unknown }).items;
  return Array.isArray(items) ? JSON.stringify(items) : null;
}

/** Preflight larger inputs to avoid accepting a read_file size refusal as a successful model answer. */
// agy prints "100 MB" without saying which megabyte; the decimal one is the smaller, so it is safe under both readings.
export const PLAN_FILE_LIMIT_BYTES = 100_000_000;

/**
 * Why a finished plan call was not served, or null when agy answered (Router R408). An answer agy returned with SUCCESS
 * outranks everything read off its streams: a tool that printed "sandbox-exec:" once turned a good answer into a Seatbelt
 * refusal. A Seatbelt refusal is sandbox-exec failing, so it also needs a non-zero exit. Pure.
 */
export function agyCallRefusal(p: { parsed: ReturnType<typeof parseAgyJson>; code: number | null; timedOut: boolean; sandboxRefused: boolean; unavailable: PlanFailure | null; seconds: number }): PlanFailure | null {
  if (!p.parsed.error && hasAnswer(p.parsed)) return null;
  if (p.sandboxRefused && typeof p.code === "number" && p.code !== 0) return { code: "sandbox", reason: `Seatbelt could not start (sandbox-exec exited ${p.code}); agy never runs unconfined` };
  if (p.timedOut) return { code: "timeout", reason: `agy timed out after ${p.seconds} s` };
  if (p.unavailable) return p.unavailable;
  if (p.parsed.error !== null) return { code: p.parsed.errorCode, reason: `agy: ${p.parsed.error}` };
  return { code: "no-answer", reason: `agy exited ${p.code} with no answer` };
}

/** Why the plan cannot read these files, or null when each is within agy's read limit (Router R364). Pure. */
export function overPlanLimit(files: { name: string; bytes: number }[]): PlanFailure | null {
  const big = files.find((f) => f.bytes > PLAN_FILE_LIMIT_BYTES);
  return big ? { code: "file-too-large", reason: `${big.name} is ${(big.bytes / 1e6).toFixed(1)} MB, over the plan's 100 MB read limit` } : null;
}

/** Clone-name for a caller file inside the scratch directory: its base name, numbered when two share one. Pure. */
export function scratchNames(files: string[]): string[] {
  const used = new Set<string>();
  return files.map((f) => {
    const b = basename(f).replace(/[^\w.+-]/g, "_") || "file";
    let name = b;
    for (let n = 1; used.has(name); n++) name = b.replace(/(\.[^.]*)?$/, (ext) => `-${n}${ext ?? ""}`);
    used.add(name);
    return name;
  });
}

/** One Gemini call on the plan, or why the plan could not serve it. Never runs agy outside Seatbelt. */
export async function agyCall(i: AgyCallInput): Promise<AgyCallResult> {
  const started = Date.now();
  // First, before anything can start agy (R364). A file that cannot be read at all fails at the clone below, as before.
  const tooBig = overPlanLimit((i.files ?? []).flatMap((f) => { try { return [{ name: basename(f), bytes: statSync(f).size }]; } catch { return []; } }));
  if (tooBig) return { served: false, ...tooBig };
  const off = agyAllowed();
  if (off) return { served: false, ...off };
  // ISC-1: a model the plan does not serve never starts agy; the plan's own list says which it serves. It is asked first, so a
  // machine without agy still sends a model the plan never serves to its key path instead of stopping as not-installed.
  i.signal?.throwIfAborted();
  const catalog = await planCatalog({}, i.signal);
  i.signal?.throwIfAborted(); // an aborted call never falls back to the key
  const planned = planModelFor(i.model, i.level ?? "medium", catalog?.ids ?? null);
  if (!planned) return { served: false, code: "model-not-on-plan", reason: notServed(i.model, catalog) ?? `the plan does not serve ${i.model}` };
  const bin = agyBin();
  if (!bin) return { served: false, code: "not-installed", reason: "agy (Antigravity's CLI) is not installed" };
  const persistent = agyHome();
  const timeoutMs = i.timeoutMs ?? 30 * 60_000;
  return planWithRetry(
    (budgetMs) => agyAttempt(i, bin, planned, persistent, budgetMs ?? Math.max(1, timeoutMs - (Date.now() - started))),
    timeoutMs, () => Date.now() - started,
    { hasSignIn: () => agyHasSignIn(persistent), reportSignedOut: (reason) => reportSignedOut(reason, persistent) },
  );
}

async function agyAttempt(i: AgyCallInput, bin: string, planned: { id: string; level: string }, persistent: string, budgetMs: number): Promise<AgyCallResult> {
  i.signal?.throwIfAborted();
  const model = planned.id;
  const started = Date.now();
  let result: AgyCallResult;
  let work = "", tmp = "", home = "", aborted = false;
  try {
    mkdirSync(persistent, { recursive: true, mode: 0o700 });
    // A throwaway copy of the workers' home, as a worker run gets (R367): its sign-in is a link to the pipe agy reads once.
    home = makeRunHome(persistent);
    work = mkdtempSync(join(realpathSync(tmpdir()), "agy-call-"));
    tmp = mkdtempSync(join(realpathSync(tmpdir()), "agy-tmp-"));
    const files = i.files ?? [];
    const names = scratchNames(files);
    // A clone on APFS is instant and shares blocks; across volumes it is a plain copy.
    files.forEach((f, n) => copyFileSync(f, join(work, names[n]!), constants.COPYFILE_FICLONE));
    const argv = ["--model", model, "--output-format", "json", "--print-timeout", "0", "--settings", agyCallSettings(files.length > 0), "--disable-slash-commands"];
    // agy's structured output takes an object at the top, so a list schema rides inside one and is unwrapped below.
    const listSchema = !!i.schema && String((i.schema as { type?: unknown }).type ?? "").toLowerCase() === "array";
    const schema = i.schema ? (listSchema ? { type: "object", properties: { items: toJsonSchema(i.schema) }, required: ["items"] } : toJsonSchema(i.schema)) : null;
    if (schema) { const sf = join(tmp, "schema.json"); writeFileSync(sf, JSON.stringify(schema)); argv.push("--json-schema", sf); }
    const fullPrompt = agyPrompt(i, names), viaStdin = fullPrompt.length > ARGV_PROMPT_LIMIT;
    if (viaStdin) { argv[argv.indexOf("--output-format") + 1] = "stream-json"; argv.push("--input-format", "stream-json", "-p="); }
    else argv.push(`-p=${fullPrompt}`);
    const realHome = realpathSync(home);
    const cache = darwinUserCacheDir();
    const sb = ["-D", `TARGET_DIR=${work}`, "-D", `TMP_DIR=${tmp}`, "-D", `HOME_DIR=${realHome}`, "-D", `CACHE_DIR=${cache}`];
    for (let k = 0; k < 5; k++) sb.push("-D", `INCLUDE_DIR_${k}=/dev/null`);
    // agy reads its sign-in once from a pipe on fd 3, so neither it nor its tools can read the file (lib/AgyHome.ts).
    const launch = signedInLaunch(persistent, "/usr/bin/sandbox-exec", [...sb, "-p", agyProfile(homedir(), realHome, true, true), bin, ...argv]);
    const child = spawn(launch.cmd, launch.args, { cwd: work, env: agyEnv(home, tmp), detached: true, stdio: [viaStdin ? "pipe" : "ignore", "pipe", "pipe"] });
    if (viaStdin) { child.stdin!.on("error", () => { /* agy exited early; its result says why */ }); child.stdin!.end(stdinMessage(fullPrompt)); }
    const kill = (sig: NodeJS.Signals) => { try { if (child.pid) process.kill(-child.pid, sig); } catch { /* gone */ } };
    const out: Buffer[] = [];
    let sandboxRefused = false, errText = "";
    // Router R408: nothing is read off the live stream as the plan refusing; agy's own result decides, after it ends.
    child.stdout!.on("data", (b: Buffer) => { out.push(b); });
    child.stderr!.on("data", (b: Buffer) => { const t = b.toString(); if (/sandbox_apply|sandbox-exec:/.test(t)) sandboxRefused = true; errText = (errText + t).slice(-65_536); });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; kill("SIGTERM"); setTimeout(() => kill("SIGKILL"), 5000).unref(); }, Math.max(1, budgetMs - (Date.now() - started)));
    const onAbort = () => { aborted = true; kill("SIGTERM"); setTimeout(() => kill("SIGKILL"), 5000).unref(); };
    i.signal?.addEventListener("abort", onAbort, { once: true });
    const code: number | null = await new Promise((res) => { child.once("close", (c: number | null) => res(c)); child.once("error", () => res(null)); });
    clearTimeout(timer);
    i.signal?.removeEventListener("abort", onAbort);
    if (aborted) throw i.signal?.reason ?? new DOMException("The operation was aborted.", "AbortError");
    const outText = Buffer.concat(out).toString("utf8");
    const parsed = parseAgyJson(outText);
    const unavailable = agyNotServed(parsed, outText, errText);
    const durationMs = Date.now() - started;
    const refusal = agyCallRefusal({ parsed, code, timedOut, sandboxRefused, unavailable, seconds: Math.round(durationMs / 1000) });
    if (refusal) result = { served: false, ...refusal };
    else {
      const json = i.schema ? schemaAnswer(parsed, schema) : null;
      const shaped = json === null ? null : unwrapList(json, listSchema);
      if (i.schema && shaped === null) result = { served: false, code: "schema-mismatch", reason: "agy's answer carried no JSON in the schema's shape" };
      else result = { served: true, text: shaped ?? (parsed.message.trim() || JSON.stringify(parsed.structured)), model, tokens: parsed.tokens, durationMs };
    }
    noteUnrecorded(recordWorkerRun({ agent: i.caller, runner: "agy", model: i.model, observed_model: model, effort: planned.level, sandbox: "read-only", slug: `plan-${i.caller.toLowerCase()}`, verdict: result.served ? "success" : result.code === "timeout" ? "timeout" : "error", exit_code: timedOut ? null : code, duration_ms: durationMs, tokens: parsed.tokens, ...(result.served ? {} : { reason: result.code }) }));
  } catch (e) {
    if (aborted || e instanceof InvariantViolation || (e as Error)?.name === "AbortError") throw e;
    // A setup step that failed (a scratch dir, a file clone, the cache dir lookup) is the plan unable to serve, not an error.
    result = { served: false, code: "setup-failed", reason: `agy could not start (${(e as Error).message.split("\n")[0]})` };
  } finally {
    for (const d of [work, tmp]) if (d) { try { rmSync(d, { recursive: true, force: true }); } catch { /* the OS clears it */ } }
    if (home) { try { closeRunHome(home, persistent); } catch (e) { console.error(`AgyCall: run home not closed: ${String(e).slice(0, 200)}`); } }
  }
  return result;
}

/** A worker-run row the record did not take is said on stderr, so a plan or key row never goes missing in silence. */
export function noteUnrecorded(recorded: string, say: (line: string) => void = console.error): void {
  if (recorded !== "recorded" && !recorded.startsWith("skipped")) say(`AgyCall: worker-run row ${recorded}`);
}

/** The row for a call that went to the API key: runner `gemini`, verdict `key`, and why it left the plan as a code (Router R449). Pure. */
export function keyCallRun(caller: string, model: string, code: ReasonCode, durationMs: number, tokens: Tokens | null): WorkerRun {
  return { agent: caller, runner: "gemini", model, observed_model: model, slug: `key-${caller.toLowerCase()}`, verdict: "key", duration_ms: durationMs, tokens, reason: code };
}

/** The record of a call that went to the API key, with why, so key spend is never silent. */
export function noteKeyCall(caller: string, model: string, code: ReasonCode, reason: string, durationMs: number, tokens: Tokens | null): void {
  if (process.env.NODE_ENV === "test") return;
  noteUnrecorded(recordWorkerRun(keyCallRun(caller, model, code, durationMs, tokens)));
  console.error(`${caller}: on the Google API key, because ${reason}`);
}
