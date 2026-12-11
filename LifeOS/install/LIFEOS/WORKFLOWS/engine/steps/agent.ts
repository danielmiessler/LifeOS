/**
 * The `agent` step (ISC-29, ISC-126). The step's declared sandbox and tools are
 * written into the argv as settings codex itself enforces, and the argv is checked
 * for them before the spawn. The live client turns the declared sandbox into the
 * Worker lanes' own per-run permission profile (CodexProgress permissionArgs, checked
 * in force by profileRefusal before the run, in an isolated codex home), so a
 * read-only step reads no credential store. Codex has no tool allowlist key: of the
 * declared tools only web access maps to a codex setting, `web_search` live when
 * WebSearch or WebFetch is declared and disabled otherwise; shell reads are always
 * there (Harness model usage ISA ISC-16, 2026-12-09, after `tools.allowlist` turned
 * out to be no codex key). The session's final message is the `submit_result` value,
 * held to the step's output schema by codex `--output-schema`; one that fails
 * validation gets one repair attempt carrying the validation errors, and a second
 * failure fails the step.
 */
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { invariant } from "../../../TOOLS/Invariant.ts";
import { withModelSlot } from "../../../TOOLS/ModelSlots.ts";
import { CODEX_KEY_VARS } from "../../../TOOLS/lib/CodexChildEnv.ts";
import { compileSchema } from "../v1.ts";
import { DEFAULT_SANDBOX, SANDBOXES, type Sandbox } from "../format.ts";
import { costOf, laneModel, serviceTierFor } from "./model.ts";
import type { AgentClient, AgentReply, StepCost, Usage } from "./types.ts";

export const SUBMIT_TOOL = "submit_result";
/** Placeholder the live client swaps for the schema file it writes. */
export const SUBMIT_SCHEMA_ARG = "<submit_result schema>";

/**
 * The argv an agent session starts with. The tool allowlist is the declared
 * list plus submit_result, and nothing else; the sandbox is the declared one,
 * or read-only when none is declared (ISC-62).
 */
/** The declared tools that need the web; every other declared tool is a shell read codex always has. */
export const WEB_TOOLS = ["WebSearch", "WebFetch"] as const;
/** Every agent step runs at high reasoning, as every agent does (PREFERENCES § Routing). */
export const AGENT_EFFORT = "high";

export function agentArgv(opts: { lane: string; sandbox?: Sandbox; tools?: readonly string[] }): string[] {
  const sandbox = opts.sandbox ?? DEFAULT_SANDBOX;
  invariant((SANDBOXES as readonly string[]).includes(sandbox), `Agent sandbox "${sandbox}" is not one of ${SANDBOXES.join(", ")}`);
  const web = (opts.tools ?? []).some(t => (WEB_TOOLS as readonly string[]).includes(t));
  return [
    "codex", "exec",
    "--model", laneModel(opts.lane),
    "-c", `model_reasoning_effort=${AGENT_EFFORT}`,
    "-c", 'approval_policy="never"',
    "-c", `web_search=${web ? '"live"' : '"disabled"'}`,
    "--sandbox", sandbox,
    "--strict-config", "--skip-git-repo-check", "--ephemeral",
    "--output-schema", SUBMIT_SCHEMA_ARG,
    "-",
  ];
}

/** Reads the sandbox and the web grant back off an argv: the assertion target for ISC-126. */
export function argvGrants(argv: readonly string[]): { sandbox: string | null; web: boolean | null } {
  const i = argv.indexOf("--sandbox");
  const ws = argv.find(a => a.startsWith("web_search="));
  return { sandbox: i >= 0 && i + 1 < argv.length ? argv[i + 1]! : null, web: ws === undefined ? null : ws === 'web_search="live"' };
}

export interface AgentStepCall {
  stepId: string;
  lane: string;
  prompt: string;
  input: unknown;
  output: unknown;
  tools?: string[];
  sandbox?: Sandbox;
  trigger: string;
  cwd: string;
  signal?: AbortSignal;
}

export interface AgentStepResult {
  value: unknown;
  cost: StepCost;
  sessions: number;
}

function briefFor(call: AgentStepCall, repair?: string[]): string {
  const parts = [
    call.prompt,
    `Input (JSON):\n${JSON.stringify(call.input ?? null)}`,
    "Finish with your final message: the JSON value the output schema describes, and nothing else.",
  ];
  if (repair) parts.push(`Your previous final value failed validation: ${repair.join("; ")}. End with a corrected value.`);
  return parts.join("\n\n");
}

export async function executeAgentStep(call: AgentStepCall, client: AgentClient): Promise<AgentStepResult> {
  invariant(call.output !== undefined, `Agent step "${call.stepId}" has no output schema for ${SUBMIT_TOOL}`);
  const argv = agentArgv({ lane: call.lane, sandbox: call.sandbox, tools: call.tools });
  const granted = argvGrants(argv);
  const wantWeb = (call.tools ?? []).some(t => (WEB_TOOLS as readonly string[]).includes(t));
  invariant(granted.sandbox === (call.sandbox ?? DEFAULT_SANDBOX), `Agent step "${call.stepId}" argv sandbox differs from the declared one`);
  invariant(granted.web === wantWeb, `Agent step "${call.stepId}" argv web access differs from the declared tools`);
  const validate = compileSchema(call.output);
  const usage: Usage = { input_tokens: 0, output_tokens: 0 };
  let errors: string[] | undefined;
  for (let session = 1; session <= 2; session++) {
    const reply: AgentReply = await client.run({ argv, prompt: briefFor(call, errors), submitSchema: call.output, cwd: call.cwd, signal: call.signal });
    usage.input_tokens += reply.usage.input_tokens;
    usage.output_tokens += reply.usage.output_tokens;
    const cost = costOf(call.lane, laneModel(call.lane), usage, serviceTierFor(call.trigger));
    if (reply.submitted === undefined) {
      errors = [`the session ended without calling ${SUBMIT_TOOL}`];
    } else {
      const check = validate(reply.submitted);
      if (check.valid) return { value: reply.submitted, cost, sessions: session };
      errors = check.errors ?? ["invalid"];
    }
    if (session === 2) {
      const error = new Error(`Agent step "${call.stepId}" ${SUBMIT_TOOL} failed validation after one repair: ${errors.join("; ")}`) as Error & { cost?: StepCost };
      error.cost = cost;
      throw error;
    }
  }
  throw new Error("Unreachable agent session state.");
}

/* ── Live client: codex exec with --output-schema as the submit_result contract ── */

/**
 * The structured value at the end of a codex session's stdout, or undefined when there is none. The final
 * message may be one line or pretty-printed over many, and progress lines may precede it, so this tries the
 * whole output, then the longest trailing run of lines that parses as a JSON object or array.
 */
export function parseSubmitted(out: string): unknown {
  const text = out.trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    /* fall through to the trailing block */
  }
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const first = lines[i]!.trimStart()[0];
    if (first !== "{" && first !== "[") continue;
    try {
      return JSON.parse(lines.slice(i).join("\n"));
    } catch {
      /* not the start of the final value; keep looking up */
    }
  }
  const last = lines[lines.length - 1]!;
  try {
    return JSON.parse(last);
  } catch {
    return undefined;
  }
}

/**
 * The production client. The declared sandbox becomes the Worker lanes' own per-run permission profile, checked in
 * force before the run (CodexProgress permissionArgs and profileRefusal), in an isolated codex home that loads no
 * AGENTS.md, hooks or skills of the interactive install; the child starts from the codex allowlist environment, never a
 * copy of this process's, and holds a machine-wide model slot while it runs. Its final message, written by codex to the
 * `-o` file and held to the schema by `--output-schema`, is the submit_result value; token usage comes from codex's
 * own `--json` events (Workflows ISA ISC-128; Harness model usage ISA ISC-16).
 */
/** Loaded at run time by a computed path, so the cloud Worker bundle never pulls in the local codex launcher. */
const LAUNCHER = ["..", "..", "..", "TOOLS", "CodexProgress.ts"].join("/");
const AGY_HOME_LIB = ["..", "..", "..", "TOOLS", "lib", "AgyHome.ts"].join("/");

/** Token counts across every `turn.completed` event in codex's `--json` output. Pure. */
export function usageOf(jsonl: string): Usage {
  const u: Usage = { input_tokens: 0, output_tokens: 0 };
  for (const line of jsonl.split("\n")) {
    if (!line.includes("turn.completed")) continue;
    try {
      const e = JSON.parse(line) as { type?: string; usage?: { input_tokens?: number; output_tokens?: number } };
      if (e.type !== "turn.completed") continue;
      u.input_tokens += Number(e.usage?.input_tokens ?? 0) || 0;
      u.output_tokens += Number(e.usage?.output_tokens ?? 0) || 0;
    } catch { /* a torn line */ }
  }
  return u;
}

/** The argv the live client spawns: the declared one with `--sandbox` replaced by the checked profile, run in workDir. Pure. */
export function liveArgv(declared: readonly string[], o: { bin: string; schemaPath: string; finalFile: string; workDir: string; permission: readonly string[] }): string[] {
  const out: string[] = [];
  for (let i = 1; i < declared.length; i++) {
    if (declared[i] === "--sandbox") { i++; continue; }
    if (declared[i] === "-" && i === declared.length - 1) break;
    out.push(declared[i] === SUBMIT_SCHEMA_ARG ? o.schemaPath : declared[i]!);
  }
  invariant(!out.includes("--sandbox") && !out.some(a => a.startsWith("--dangerously")), "an agent step's live argv carries its profile, never a bare sandbox or a bypass");
  return [o.bin, ...out, ...o.permission, "--cd", o.workDir, "--json", "-o", o.finalFile, "-"];
}

export const liveAgentClient: AgentClient = {
  async run(request) {
    const cp = (await import(new URL(LAUNCHER, import.meta.url).href)) as typeof import("../../../TOOLS/CodexProgress.ts");
    const ah = (await import(new URL(AGY_HOME_LIB, import.meta.url).href)) as typeof import("../../../TOOLS/lib/AgyHome.ts");
    const declaredSandbox = request.argv[request.argv.indexOf("--sandbox") + 1];
    invariant(declaredSandbox === "read-only" || declaredSandbox === "workspace-write", "an agent step declares read-only or workspace-write");
    const home = process.env.HOME || homedir();
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "workflow-agent-"));
    const root = cp.codexRunTmpRoot();
    const runTmp = realpathSync(ah.makeRunDir(root));
    try {
      const schemaPath = join(dir, "submit_result.schema.json"), finalFile = join(dir, "final.txt");
      writeFileSync(schemaPath, JSON.stringify(request.submitSchema));
      const workDir = realpathSync(request.cwd);
      const codexHome = await cp.buildIsolatedCodexHome(home, "workflow-agent");
      const writable = cp.extraWritableDirs(workDir, declaredSandbox);
      const permission = cp.permissionArgs({ sandbox: declaredSandbox, home, runTmp, workDir, writeDirs: writable, codexHome });
      const bin = request.argv[0]!.startsWith("/") ? request.argv[0]! : (cp.preflightCodex(home) ?? "codex");
      // Subscription only, as before: no OpenAI key variable reaches an agent step, even where no sign-in file exists.
      const env = Object.fromEntries(Object.entries(cp.codexSpawnEnv(process.env, codexHome, runTmp, home)).filter(([k]) => !(CODEX_KEY_VARS as readonly string[]).includes(k)));
      const refused = cp.profileRefusal(bin, permission, env, { cwd: workDir, ...cp.profileCanaries({ sandbox: declaredSandbox, home, workDir, writable, codexHome }) });
      if (refused) throw new Error(`agent step refused: ${refused}`);
      const argv = liveArgv(request.argv, { bin, schemaPath, finalFile, workDir, permission });
      return await withModelSlot("codex agent step", async () => {
        const proc = Bun.spawn(argv, { cwd: workDir, stdin: new TextEncoder().encode(request.prompt), stdout: "pipe", stderr: "pipe", env });
        const kill = () => proc.kill("SIGKILL");
        request.signal?.addEventListener("abort", kill, { once: true });
        try {
          // Both pipes drain together, so a chatty stderr can never fill and stall the child.
          const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
          if (code !== 0) throw new Error(`codex exited with code ${code}: ${err.trim().split("\n").pop()?.slice(0, 200) ?? ""}`);
          let final = "";
          try { final = readFileSync(finalFile, "utf8"); } catch { /* no final message: the step's repair path reports it */ }
          return { submitted: parseSubmitted(final), usage: usageOf(out) };
        } finally {
          request.signal?.removeEventListener("abort", kill);
          kill();
        }
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
      try { ah.closeRunHome(runTmp, "", root); } catch { /* the next run's sweep removes it */ }
    }
  },
};
