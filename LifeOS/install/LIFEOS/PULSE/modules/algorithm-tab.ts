/**
 * Algorithm Pulse module — the complete thinking chain of the running system,
 * visible, summarized, and editable. Everything the Algorithm pertains to:
 * the constitutional context (the Constitution and the Preferences),
 * the context-injection hooks, the versioned doctrine, the on-demand rule
 * files, the ISA system (format spec, system doc, skill), and the run-layer
 * enforcement hooks.
 *
 * Serves the /algorithm tab:
 *   GET  /api/algorithm-tab                       — composed payload: version, the
 *        full chain catalog (every file with role, stage, per-file AI summary +
 *        staleness + age), live criteria/teeth counts parsed from the doctrine,
 *        version history, and the cached overview explanation with its age. The
 *        GET only reads the summary file; it never starts a model call (Pulse ISA
 *        F9, ISC-56). The algorithm-tab-summary workflow regenerates stale cards
 *        and the overview every 30 minutes, asking the model only for a file whose
 *        content hash moved (and the overview when the chain hash moved).
 *   GET  /api/algorithm-tab/file?id=<id>[&version=vX.Y.Z]
 *        — content + mtime for one chain file (doctrine history via version=).
 *   POST /api/algorithm-tab/file                  — save an editable chain file in
 *        place: mtime conflict check, TS syntax gate for hook source
 *        (Bun.Transpiler — a hook that doesn't parse never reaches disk),
 *        freshness-frontmatter bump for markdown, git commit in the file's REAL
 *        repo (USER symlink targets commit in the USER repo). Starts the summary
 *        workflow so the changed card refreshes without waiting for its interval.
 *   POST /api/algorithm-tab/summary/regenerate    — start the summary workflow with force; an install that has no
 *        such workflow answers 200 { ok: false, configured: false, reason } and starts nothing.
 *
 * CLI (the workflow's step): bun LIFEOS/PULSE/modules/algorithm-tab.ts regenerate [--force]
 *   One JSON value on stdout; exit 1 when any model call failed. A workflow input of {"force":true} on stdin also forces.
 *
 * Summaries (MEMORY/STATE/algorithm-tab-summary.json, schema v2):
 *   overview — the simple how-it-all-works explanation (Inference level high).
 *   files[id] — per-file card: what it performs, when it fires, how it affects
 *   the overall system (Inference level low), cached by content sha256.
 *
 * Security: file access is a fixed server-side whitelist keyed by id — client
 * paths are never accepted. Git runs via arg-array spawn only (no shell
 * interpolation). Tagged doctrine versions are immutable by construction: the
 * writer refuses to overwrite an existing v*.md.
 *
 * Who can write: a chain-file save replaces hook source that runs on every session, so every state-changing route
 * here answers only a loopback peer (Pulse ISA ISC-535). pulse.ts passes the socket's peer address; a non-loopback
 * peer, possible only when LIFEOS_PULSE_BIND_ALL opens Pulse to the LAN, gets a 403 before any body is read. In the
 * default loopback bind, pulse.ts's Host check (anti-DNS-rebinding) and its cross-site write gate stand in front of
 * this module too (lib/host-guard.ts). Pulse has no sign-in, so the peer address is the authority.
 *
 * A request `tailscale serve --http` proxies in arrives on a loopback socket carrying X-Forwarded-For, so the socket
 * check alone cannot tell it from a local process. The hook-source save therefore also refuses any request carrying
 * X-Forwarded-For: only a process on this Mac writes hook source, never a tailnet caller. The reads stay reachable
 * through the proxy for the principal's own devices (they pass the tailnet identity and device gate in
 * lib/module-caller.ts), since the dashboard is read from those devices.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { commitOwn } from "../../TOOLS/CommitOwn.ts";
import { getClaudeDir } from "../../TOOLS/Paths.ts";
import { inference as runInference } from "../../TOOLS/Inference.ts";
import { invariant } from "../../TOOLS/Invariant.ts";
import { bumpVersion, compareVersions } from "../../TOOLS/Version.ts";
import { isLoopbackPeer } from "../lib.ts";
import { callerRefusedResponse, moduleCallerRefusal } from "../lib/module-caller.ts";

const MODULE_NAME = "algorithm-tab";
// The install root (CLAUDE_PLUGIN_ROOT, CLAUDE_CONFIG_DIR or LIFEOS_SKILLS_DIR), ~/.claude on a default install (public PR #3156, @photomohsen).
const HOME = getClaudeDir();
const LIFEOS_DIR = join(HOME, "LIFEOS");
const ALGO_DIR = join(LIFEOS_DIR, "ALGORITHM");
const STATE_PATH = join(LIFEOS_DIR, "MEMORY", "STATE", "algorithm-tab-summary.json");

const WORKFLOW_CLI = join(LIFEOS_DIR, "WORKFLOWS", "workflow.ts");
const SUMMARY_WORKFLOW = "algorithm-tab-summary";
/** Workflow definitions are the reader's own files; an install that never wrote this one has no summaries to refresh. */
const summaryWorkflowDefinition = () => join(LIFEOS_DIR, "USER", "WORKFLOWS", SUMMARY_WORKFLOW + ".workflow.yaml");
const SUMMARY_UNAVAILABLE = "Explanations are not set up on this install, so nothing writes them.";
const SUMMARY_SWITCHED_OFF = "Explanations are switched off on this install, so nothing writes them yet.";

const state: {
  running: boolean;
  /** A regeneration pass running in this process: the CLI's own pass, never a Pulse request. */
  generating: boolean;
  /** The summary workflow run a POST started, while it is alive. */
  workflowRun: ReturnType<typeof Bun.spawn> | null;
} = { running: false, generating: false, workflowRun: null };

/* ── The chain catalog — the fixed whitelist of thinking-chain files ── */

type Stage = "context" | "doctrine" | "isa" | "run" | "ondemand";

interface ChainSpec {
  id: string;
  name: string;
  /** Display path, relative to ~/.claude */
  rel: string;
  role: string;
  loaded: string;
  stage: Stage;
  editable: boolean;
  kind: "markdown" | "code";
}

const CHAIN: ChainSpec[] = [
  /* ── Every turn: the standing context ── */
  {
    id: "system-prompt", name: "System Prompt", rel: "LIFEOS/CONSTITUTION.md",
    role: "The constitutional layer — the five constitutional rules, the ONE output format, verification doctrine, security protocol, hard prohibitions. Highest authority; wins every conflict.",
    loaded: "Every turn (appended system prompt)", stage: "context", editable: true, kind: "markdown",
  },
  {
    id: "operational-preferences", name: "Preferences", rel: "LIFEOS/USER/CONFIG/PREFERENCES.md",
    role: "Principal-specific operating rules — model selection, versioning, deploy doctrine, design variety, releases, autonomy boundaries. Loaded every turn.",
    loaded: "Every turn (StartupContext.ts)", stage: "context", editable: true, kind: "markdown",
  },
  {
    id: "load-context-hook", name: "LoadContext hook", rel: "hooks/LoadContext.hook.ts",
    role: "SessionStart injection — builds the LifeOS dynamic context block (learning frames, active work, architecture pointers) the session opens with.",
    loaded: "SessionStart (every new session)", stage: "context", editable: true, kind: "code",
  },
  {
    id: "load-memory-hook", name: "LoadMemory hook", rel: "hooks/LoadMemory.hook.ts",
    role: "Every-prompt injection of the hot-layer memory files (PRINCIPAL_MEMORY, DA_MEMORY) so each turn sees current memory.",
    loaded: "Every prompt (UserPromptSubmit)", stage: "context", editable: true, kind: "code",
  },

  /* ── The doctrine ── */
  {
    id: "doctrine", name: "The Algorithm (Constitution § A run is complete when)", rel: "LIFEOS/CONSTITUTION.md",
    role: "The thinking loop itself — euphoric surprise as the target, the ISA as hill + instrument, the 16 done-criteria with their teeth (HOOK/CHECK/SELF), the event nudge table, spend doctrine. Read at the start of any substantial run.",
    loaded: "Every turn (part of the Constitution; edit it on the Constitution card)", stage: "doctrine", editable: false, kind: "markdown",
  },
  {
    id: "changelog", name: "Algorithm Changelog", rel: "LIFEOS/ALGORITHM/changelog.md",
    role: "Every doctrine version's full history: what changed, why, migration and rollback recipes. Doctrine files stay lean; history lives here.",
    loaded: "On demand", stage: "doctrine", editable: true, kind: "markdown",
  },

  /* ── The ISA system ── */
  {
    id: "isa-format", name: "ISA Format Spec", rel: "LIFEOS/DOCUMENTATION/ISA/ISAFormat.md",
    role: "The contract for the Ideal State Artifact — section order, criterion shapes, ID stability, the Splitting and Variation tests. The ISA is where 'done' gets written down before building.",
    loaded: "During a run (ISA work)", stage: "isa", editable: true, kind: "markdown",
  },
  {
    id: "isa-system", name: "ISA System doc", rel: "LIFEOS/DOCUMENTATION/ISA/ISASystem.md",
    role: "How the ISA subsystem works end to end — lifecycle, homes (repo ISA vs MEMORY/WORK), sync to Pulse, resume semantics.",
    loaded: "On demand (ISA architecture)", stage: "isa", editable: true, kind: "markdown",
  },
  {
    id: "isa-skill", name: "ISA skill", rel: "skills/ISA/SKILL.md",
    role: "The skill that scaffolds, interviews, scores completeness, reconciles, and appends to ISAs — the operational front door to the ISA system.",
    loaded: "On invocation (ISA operations)", stage: "isa", editable: true, kind: "markdown",
  },
  {
    id: "isasync-hook", name: "ISASync hook", rel: "hooks/ISASync.hook.ts",
    role: "Mirrors every ISA write to the work registry (work.json) → Pulse. This write IS the run telemetry — criterion 13's carrier.",
    loaded: "Event-driven (ISA writes)", stage: "isa", editable: true, kind: "code",
  },
  {
    id: "checkpoint-hook", name: "CheckpointPerISC hook", rel: "hooks/CheckpointPerISC.hook.ts",
    role: "Auto git-commit on every criterion close (`[ ]`→`[x]`) — evidence trail per closed criterion, part of the evidence rule's teeth (Constitution § The Climb).",
    loaded: "Event-driven (ISA criterion edits)", stage: "isa", editable: true, kind: "code",
  },
  {
    id: "isa-render-hook", name: "ISARenderOnStop hook", rel: "hooks/ISARenderOnStop.hook.ts",
    role: "Re-renders edited ISAs at end-of-turn so the HTML mirror stays current with the artifact.",
    loaded: "Stop (turn end, when ISAs changed)", stage: "isa", editable: true, kind: "code",
  },

  /* ── The run layer: live nudges + gates ── */
  {
    id: "nudge-hook", name: "AlgorithmNudge hook", rel: "hooks/AlgorithmNudge.hook.ts",
    role: "The live event layer — deterministic nudges fired at the moment they're answerable: skill-routing, late-ISA, depth directives (always-on); probe-failure, mid-run messages, spend checks (run-scoped).",
    loaded: "Event-driven (every prompt / tool result)", stage: "run", editable: true, kind: "code",
  },
  {
    id: "verification-gate", name: "VerificationGate hook", rel: "hooks/VerificationGate.hook.ts",
    role: "Mechanical teeth for the evidence rule (Constitution § The Climb) — no criterion closes without tool evidence of the right modality; web/UI criteria need a real browser, appearance criteria need viewed pixels.",
    loaded: "Event-driven (criterion close / stop)", stage: "run", editable: true, kind: "code",
  },
  {
    id: "stop-gates", name: "StopGates hook", rel: "hooks/StopGates.hook.ts",
    role: "The ONE Stop-event gate runner — merges the per-turn gate spawns into a single process reading stdin once; each gate file stays owner of its logic.",
    loaded: "Stop (every turn end)", stage: "run", editable: true, kind: "code",
  },
  {
    id: "format-gate", name: "FormatGate hook", rel: "hooks/FormatGate.hook.ts",
    role: "Deterministic Stop-hook teeth for the ONE output format — closer last, hook-fed memory lines echoed verbatim.",
    loaded: "Stop (every turn end)", stage: "run", editable: true, kind: "code",
  },
  {
    id: "drift-reminder", name: "DriftReminder hook", rel: "hooks/DriftReminder.hook.ts",
    role: "Voice/format drift nudge — flags when output slides away from the DA voice contract so the next turn corrects.",
    loaded: "Every prompt (UserPromptSubmit)", stage: "run", editable: true, kind: "code",
  },

  /* ── On demand: the rule files the Algorithm loads by trigger ── */
  {
    id: "philosophy", name: "Philosophy", rel: "LIFEOS/RULES/Philosophy.md",
    role: "Why the system works this way — Deutsch epistemology, hard-to-vary claims, ideal-state prompting, the bitter-lesson stance on scaffolding.",
    loaded: "On demand (explaining / documenting)", stage: "ondemand", editable: true, kind: "markdown",
  },
  {
    id: "verification-expanded", name: "Verification Doctrine", rel: "LIFEOS/RULES/Verification.md",
    role: "The ONE home of the six incident-derived verification rules (modality fidelity, defer-never-substitute, appearance ≠ existence, reproduce-before-fixing, temporal fidelity, restore-parity). Cites incidents by INC-ID.",
    loaded: "On demand (web/UI verification)", stage: "ondemand", editable: true, kind: "markdown",
  },
  {
    id: "incidents", name: "Incidents", rel: "LIFEOS/MEMORY/LEARNING/INCIDENTS/README.md",
    role: "The self-improvement loop's evidence base — one INC-YYYYMMDD-<slug>.md per verified LifeOS failure, cited by ID from rules and doctrine; narratives live here and only here.",
    loaded: "On demand (following an INC citation)", stage: "ondemand", editable: true, kind: "markdown",
  },
  {
    id: "self-healing", name: "Self-Healing", rel: "LIFEOS/RULES/SelfHealing.md",
    role: "Where a new rule or fix structurally lives — hooks for enforcement, the Constitution's Context map for routing, skills for domain behavior, KNOWLEDGE for facts. Fix the system, not your notes.",
    loaded: "On demand (encoding a learning / degraded state)", stage: "ondemand", editable: true, kind: "markdown",
  },
  {
    id: "writing-style-backstop", name: "Writing Style Backstop", rel: "LIFEOS/USER/DIGITAL_ASSISTANT/REFERENCE/WritingStyleBackstop.md",
    role: "The complete voice doctrine — ban lists, banned rhythms, the pre-emit checks, long-form exemplars. Loaded when auditing writing or a drift flag fires.",
    loaded: "On demand (writing audit / drift flag)", stage: "ondemand", editable: true, kind: "markdown",
  },
];

const STAGE_ORDER: Stage[] = ["context", "doctrine", "isa", "run", "ondemand"];

function chainPath(spec: ChainSpec, version?: string): string {
  // The Algorithm lives in the Constitution; a version= request reads a historical v-file.
  if (spec.id === "doctrine" && version) return join(ALGO_DIR, `v${version}.md`);
  return join(HOME, spec.rel);
}

function readLatestSync(): string {
  try {
    return readFileSync(join(ALGO_DIR, "LATEST"), "utf8").trim();
  } catch {
    return "0.0.0.0";
  }
}

/* ── Doctrine parsing — criteria + teeth, live from the file ── */

function parseClaims(doctrine: string): { total: number; hook: number; check: number; self: number } {
  const m = doctrine.match(/## A run is complete when([\s\S]*?)(?=\n## )/);
  const body = m ? m[1] : "";
  const items = body.match(/^\d+\.\s/gm) ?? [];
  return {
    total: items.length,
    hook: (body.match(/\(HOOK/g) ?? []).length,
    check: (body.match(/\(CHECK/g) ?? []).length,
    self: (body.match(/\(SELF/g) ?? []).length,
  };
}

function listVersions(): { version: string; mtime: string }[] {
  // Doctrine files are v<Major.Minor.Feature.Patch>.md; legacy v<Major.Feature.Patch>.md files still list, ordered as M.0.F.P.
  const out: { version: string; mtime: string }[] = [];
  let names: string[] = [];
  try { names = readdirSync(ALGO_DIR); } catch { /* no doctrine history on this install */ }
  for (const f of names) {
    const m = f.match(/^v(\d+\.\d+\.\d+(?:\.\d+)?)\.md$/);
    if (!m) continue;
    out.push({ version: m[1]!, mtime: statSync(join(ALGO_DIR, f)).mtime.toISOString() });
  }
  out.sort((a, b) => compareVersions(b.version, a.version));
  return out;
}

/* ── Summary store (schema v2: overview + per-file cards) ── */

interface FileSummary { hash: string; generated_at: string; markdown: string }
interface SummaryStore {
  overview: { generated_at: string; chain_hash: string; level: string; markdown: string } | null;
  files: Record<string, FileSummary>;
}

async function readStore(): Promise<SummaryStore> {
  try {
    const raw = JSON.parse(await Bun.file(STATE_PATH).text());
    if (raw && typeof raw === "object" && "files" in raw) return raw as SummaryStore;
    // v1 migration: the old file WAS the overview.
    if (raw && raw.markdown) {
      return { overview: { generated_at: raw.generated_at, chain_hash: raw.chain_hash, level: raw.level ?? "high", markdown: raw.markdown }, files: {} };
    }
  } catch { /* fresh store */ }
  return { overview: null, files: {} };
}

async function writeStore(store: SummaryStore): Promise<void> {
  const hex64 = /^[0-9a-f]{64}$/;
  invariant(store.overview === null || (hex64.test(store.overview.chain_hash) && store.overview.markdown.trim().length > 0), "an overview is written with the chain hash it describes and a body");
  invariant(Object.values(store.files).every((f) => hex64.test(f.hash) && f.markdown.trim().length > 0), "every card names the content hash it describes and has a body");
  await Bun.write(STATE_PATH, JSON.stringify(store, null, 2));
}

function contentHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function chainHash(): Promise<string> {
  const h = createHash("sha256");
  for (const spec of CHAIN) {
    try {
      h.update(await Bun.file(chainPath(spec)).text());
    } catch { h.update(`missing:${spec.id}`); }
  }
  return h.digest("hex");
}

/* ── Inference ── */

// In-process call, not a `bun Inference.ts <system> <user>` subprocess: both prompts used to ride on argv, and
// the overview joins every chain file into one argument, so a large chain hit E2BIG and the overview was never
// written. The library call sends the user prompt on stdin and moves a large system prompt into a temp file.
// A throw or a failed call is a null result, the way a non-zero exit was. (public PR #2375)
export async function inference(level: "low" | "high", system: string, user: string, timeoutMs: number): Promise<string | null> {
  let result;
  try {
    result = await runInference({ level, systemPrompt: system, userPrompt: user, timeout: timeoutMs });
  } catch (err) {
    console.error(`[${MODULE_NAME}] inference(${level}) threw: ${String((err as Error)?.message ?? err).slice(0, 300)}`);
    return null;
  }
  const out = result.output ?? "";
  if (!result.success || !out.trim()) {
    console.error(`[${MODULE_NAME}] inference(${level}) failed: ${(result.error ?? "empty output").slice(0, 300)}`);
    return null;
  }
  // Strip trailing meta-commentary paragraphs the model sometimes appends.
  const paras = out.trim().split(/\n{2,}/);
  while (paras.length > 1 && /^[*_(\s]*Note[:\s]/i.test(paras[paras.length - 1])) paras.pop();
  return paras.join("\n\n").trim();
}

const OVERVIEW_PROMPT = `You are writing the "How this system works" panel for the Pulse Algorithm dashboard — the page where the principal inspects how their AI system thinks. You are given the live contents of every file in the thinking chain.

Write it SIMPLE. The reader is smart but should not need to already know the system.

Shape:
- Open with ONE plain paragraph (3-5 sentences, no header) that explains the whole thing to someone with zero context: what happens when a message arrives, how the system decides whether it's a quick answer or real work, what an ISA is in plain words (a written definition of "done" made of testable criteria), and why nothing counts as done without tool evidence.
- Then exactly these sections, each 2-4 short sentences of plain language:
  ## Every turn — what loads before the first token and what wins conflicts.
  ## When work is real — how a run works: write done down, climb, close criteria on evidence.
  ## The teeth — hooks that block mechanically vs checks vs self-attestation; name the actual hook files.
  ## Where the rules live — which files carry what, so the reader knows what to edit to change behavior.

250-450 words total. Plain words a Paul Graham essay would use — no jargon without a five-word gloss, no marketing register, no bullet spam. Ground every statement in the provided files; name real filenames so the reader can jump to them.

Output ONLY the markdown. No preamble, no closing notes, no meta-commentary.`;

const FILE_PROMPT = `You are writing the summary card for ONE file in the Pulse Algorithm dashboard. The reader wants to quickly and deeply understand what this file is doing in their AI system.

Write 3-5 short sentences of plain language covering: (1) what this file actually performs — what happens when it loads or fires; (2) when it runs; (3) how it affects the overall Algorithm system — what would change or break if it vanished. If it's a hook, say what event triggers it and what it blocks or injects. No headers, no lists, no preamble — just the sentences.`;

/* ── Regeneration — per-file cards first, then the overview ── */

export interface RegenerateResult {
  ok: boolean;
  files_written: string[];
  files_failed: string[];
  overview_written: boolean;
  overview_failed: boolean;
  chain_hash: string;
  error?: string;
}

/**
 * One regeneration pass: a card for every file whose content hash moved (or has none), then the overview when the
 * chain hash moved. Runs in the algorithm-tab-summary workflow, never on a Pulse request (ISC-56).
 */
export async function regenerateAll(force = false): Promise<RegenerateResult> {
  const overallHash = await chainHash();
  const result: RegenerateResult = { ok: true, files_written: [], files_failed: [], overview_written: false, overview_failed: false, chain_hash: overallHash };
  if (state.generating) return { ...result, ok: false, error: "a regeneration pass is already running in this process" };
  state.generating = true;
  try {
    const store = await readStore();

    for (const spec of CHAIN) {
      let content: string;
      try { content = await Bun.file(chainPath(spec)).text(); } catch { continue; }
      const hash = contentHash(content);
      if (!force && store.files[spec.id]?.hash === hash) continue;
      const body = content.length > 14000 ? `${content.slice(0, 14000)}\n\n[…truncated]` : content;
      const md = await inference(
        "low",
        FILE_PROMPT,
        `FILE: ${spec.rel}\nSTATED ROLE: ${spec.role}\nLOADS: ${spec.loaded}\n\n${body}`,
        120_000,
      );
      if (md) {
        store.files[spec.id] = { hash, generated_at: new Date().toISOString(), markdown: md };
        await writeStore(store); // persist incrementally — a crash keeps finished cards
        result.files_written.push(spec.id);
      } else {
        result.files_failed.push(spec.id);
      }
    }

    if (force || !store.overview || store.overview.chain_hash !== overallHash) {
      const parts: string[] = [];
      for (const spec of CHAIN) {
        try {
          const content = await Bun.file(chainPath(spec)).text();
          const body = spec.kind === "code" ? content.slice(0, 4000) : content;
          parts.push(`===== FILE: ${spec.rel} (${spec.role}) =====\n${body}`);
        } catch { /* missing file — skip */ }
      }
      const md = await inference("high", OVERVIEW_PROMPT, parts.join("\n\n"), 300_000);
      if (md) {
        store.overview = { generated_at: new Date().toISOString(), chain_hash: overallHash, level: "high", markdown: md };
        await writeStore(store);
        result.overview_written = true;
      } else {
        result.overview_failed = true;
      }
    }
    result.ok = result.files_failed.length === 0 && !result.overview_failed;
    console.error(`[${MODULE_NAME}] regeneration pass done: ${result.files_written.length} card(s), overview ${result.overview_written ? "written" : "unchanged"}${result.ok ? "" : " (with failures)"}`);
  } catch (e: any) {
    result.ok = false;
    result.error = String(e?.message ?? e);
    console.error(`[${MODULE_NAME}] regeneration pass FAILED: ${result.error}`);
  } finally {
    state.generating = false;
  }
  return result;
}

/** The argv a POST runs: the summary workflow, so every model call happens inside a Workflow (ISC-56). */
export function summaryWorkflowArgv(force: boolean): string[] {
  return [process.execPath, WORKFLOW_CLI, "run", SUMMARY_WORKFLOW, "--input", JSON.stringify({ force }), "--json"];
}

/** Starts the summary workflow unless one this module started is still running. False when it did not start one. */
function startSummaryWorkflow(force: boolean): boolean {
  if (state.workflowRun && state.workflowRun.exitCode === null) return false;
  if (!summaryAvailable()) {
    console.error(`[${MODULE_NAME}] summary workflow not started: ${WORKFLOW_CLI} or the ${SUMMARY_WORKFLOW} definition is missing`);
    return false;
  }
  const proc = Bun.spawn(summaryWorkflowArgv(force), { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  state.workflowRun = proc;
  proc.exited.then((code) => {
    // The workflow ledger records the run; a non-zero exit is logged so a failed start is never silent.
    if (code !== 0) console.error(`[${MODULE_NAME}] ${SUMMARY_WORKFLOW} run exited ${code}; see workflow runs ${SUMMARY_WORKFLOW}`);
    if (state.workflowRun === proc) state.workflowRun = null;
  });
  return true;
}

const summaryRunAlive = (): boolean => state.workflowRun !== null && state.workflowRun.exitCode === null;

/** True when the workflow runner and this install's own summary definition both exist. */
const summaryAvailable = (): boolean => existsSync(WORKFLOW_CLI) && existsSync(summaryWorkflowDefinition());

/** True when the summary definition says enabled: false, as the shipped one does until the reader switches it on (ISC-1556). */
function summarySwitchedOff(): boolean {
  try {
    const def = Bun.YAML.parse(readFileSync(summaryWorkflowDefinition(), "utf8")) as { enabled?: unknown } | null;
    return typeof def === "object" && def !== null && def.enabled === false;
  } catch { return false; }
}

/* ── Git — arg-array spawn only, repo chosen from the file's REAL path ── */

// The USER tree can be a symlink into a separate data repo; a commit for a file that resolves there lands in
// that repo, so the repo is asked of git from the file's own directory, never assumed.
function repoFor(absPath: string): string {
  try {
    const dir = dirname(realpathSync(absPath));
    const r = Bun.spawnSync(["git", "-C", dir, "rev-parse", "--show-toplevel"], { stdout: "pipe", stderr: "ignore" });
    const top = r.exitCode === 0 ? r.stdout.toString().trim() : "";
    if (top) return top;
  } catch { /* fall through */ }
  return HOME;
}


// Only the named paths, through `git commit --only` (CommitOwn): the index is shared with other sessions, and a plain
// `git commit` after `git add` took whatever they had staged (Pulse ISA ISC-483). A refused commit leaves nothing staged.
async function commitFiles(absPaths: string[], message: string): Promise<{ committed: boolean; detail: string }> {
  const repo = repoFor(absPaths[0]);
  const real = absPaths.map((p) => { try { return realpathSync(p); } catch { return p; } });
  const r = commitOwn(real, [message], repo);
  if (!r.ok) return { committed: false, detail: r.error ?? "git commit failed" };
  return { committed: true, detail: `${r.commit} in ${repo === HOME ? "the config repo" : "the file's own repo"}` };
}

/* ── Frontmatter freshness — bump what the file actually carries ── */

function bumpFrontmatter(content: string): string {
  const fm = content.match(/^---\n([\s\S]*?)\n---/);
  if (!fm) return content;
  let head = fm[1];
  const now = new Date().toISOString();
  if (/^last_updated:/m.test(head)) {
    head = head.replace(/^last_updated:.*$/m, `last_updated: ${now}`);
    head = head.replace(/^last_updated_by:.*$/m, "last_updated_by: pulse-algorithm-tab");
  }
  // Patch bump on the frontmatter marker: four-level Major.Minor.Feature.Patch, or legacy three-level (written back four-level).
  const vm = head.match(/^version:\s*(\d+\.\d+\.\d+(?:\.\d+)?)\s*$/m);
  if (vm) head = head.replace(/^version:\s*\d+\.\d+\.\d+(?:\.\d+)?\s*$/m, () => `version: ${bumpVersion(vm[1]!, "patch")}`);
  return content.replace(fm[0], `---\n${head}\n---`);
}

/* ── TS syntax gate — a hook that doesn't parse never reaches disk ── */

function syntaxCheck(content: string): string | null {
  try {
    new Bun.Transpiler({ loader: "ts" }).transformSync(content);
    return null;
  } catch (e: any) {
    return String(e?.message ?? e);
  }
}

/* ── The in-place chain-file save ── */

async function saveFile(body: { id?: string; content?: string; expectedMtime?: string }): Promise<Response> {
  const spec = CHAIN.find((s) => s.id === body.id);
  if (!spec) return Response.json({ error: "unknown file id" }, { status: 404 });
  if (!spec.editable) return Response.json({ error: `${spec.name} is view-only` }, { status: 403 });
  if (spec.id === "doctrine") return Response.json({ error: "the Algorithm is part of the Constitution: edit it on the Constitution card" }, { status: 400 });
  if (!body.content || typeof body.content !== "string" || body.content.length < 50) {
    return Response.json({ error: "content missing or implausibly short" }, { status: 400 });
  }
  const path = chainPath(spec);
  const st = statSync(path);
  if (body.expectedMtime && st.mtime.toISOString() !== body.expectedMtime) {
    return Response.json({ error: "file changed on disk since you loaded it — reload and re-apply", mtime: st.mtime.toISOString() }, { status: 409 });
  }
  if (spec.kind === "code") {
    const syntaxErr = syntaxCheck(body.content);
    if (syntaxErr) {
      return Response.json({ error: `TS syntax check failed — not saved: ${syntaxErr.slice(0, 300)}` }, { status: 422 });
    }
  }
  const finalContent = spec.kind === "markdown" ? bumpFrontmatter(body.content) : body.content;
  await Bun.write(path, finalContent);
  const commit = await commitFiles([path], `${spec.kind === "code" ? "hooks" : "rules"}: edit ${spec.rel} via Pulse Algorithm tab`);

  // The summary workflow refreshes this file's card (and the overview).
  startSummaryWorkflow(false);

  return Response.json({ ok: true, mtime: statSync(path).mtime.toISOString(), commit });
}

/* ── Compose the main payload ── */

async function compose(): Promise<unknown> {
  const errors: Record<string, string> = {};
  const version = readLatestSync();

  let doctrine = "";
  try { doctrine = await Bun.file(chainPath(CHAIN.find((s) => s.id === "doctrine")!)).text(); }
  catch (e: any) { errors.doctrine = String(e?.message ?? e); }

  const store = await readStore();
  const hash = await chainHash();
  const nowMs = Date.now();
  const ageOf = (iso: string): number | null => { const t = Date.parse(iso); return Number.isFinite(t) ? Math.max(0, nowMs - t) : null; };

  // The changelog is created by the first doctrine bump and is intentionally
  // absent from public releases before then; do not render a dead card for it.
  // The incidents index is the same kind of file: no install step writes it, so a fresh install has none and
  // its absence is not a degraded probe. Files under USER are the reader's own, written when they set the system
  // up, so their absence is not a degraded probe either.
  const CREATED_ON_FIRST_USE = new Set(["changelog", "incidents"]);
  const readersOwn = (spec: ChainSpec) => spec.rel.startsWith("LIFEOS/USER/");
  const visibleChain = CHAIN.filter((spec) => !(CREATED_ON_FIRST_USE.has(spec.id) || readersOwn(spec)) || existsSync(chainPath(spec)));
  const chain = await Promise.all(visibleChain.map(async (spec) => {
    const path = chainPath(spec);
    let bytes = 0, mtime: string | null = null, fileHash: string | null = null;
    try {
      const st = statSync(path);
      bytes = st.size;
      mtime = st.mtime.toISOString();
      fileHash = contentHash(await Bun.file(path).text());
    } catch { errors[spec.id] = "missing on disk"; }
    const card = store.files[spec.id] ?? null;
    return {
      id: spec.id, name: spec.name,
      rel: spec.rel,
      role: spec.role, loaded: spec.loaded, stage: spec.stage, editable: spec.editable, kind: spec.kind,
      bytes, mtime,
      summary: card ? { markdown: card.markdown, generated_at: card.generated_at, age_ms: ageOf(card.generated_at), stale: fileHash !== null && card.hash !== fileHash } : null,
    };
  }));

  // Read only (ISC-56): a stale card or overview is reported, and the summary workflow rewrites it on its next pass.

  return {
    generated_at: new Date().toISOString(),
    version,
    claims: parseClaims(doctrine),
    stages: STAGE_ORDER,
    chain,
    versions: listVersions().slice(0, 20),
    summary: store.overview
      ? { generated_at: store.overview.generated_at, age_ms: ageOf(store.overview.generated_at), level: store.overview.level, stale: store.overview.chain_hash !== hash, markdown: store.overview.markdown }
      : null,
    summary_workflow: SUMMARY_WORKFLOW,
    summary_available: summaryAvailable(),
    // Never set up (Pulse ISA F67): no overview was ever written and nothing on this install can write one. Filed under
    // `unavailable`, beside the rest of the answer, so only the overview part is ever sampled; the chain stays real.
    // A shipped definition that is still switched off writes nothing until the reader turns it on (ISC-1556).
    ...(!store.overview && !summaryAvailable() ? { unavailable: { summary: { reason: SUMMARY_UNAVAILABLE } } }
      : !store.overview && summarySwitchedOff() ? { unavailable: { summary: { reason: SUMMARY_SWITCHED_OFF } } } : {}),
    generating: summaryRunAlive(),
    ...(Object.keys(errors).length ? { errors } : {}),
  };
}

/* ── Module surface ── */

export function start(): void {
  state.running = true;
  console.log(`[${MODULE_NAME}] Started — serving /api/algorithm-tab (${CHAIN.length} chain files)`);
}

/**
 * `peerAddress` is the socket's remote address (Bun's server.requestIP). Every route answers loopback only: a hook-source
 * save is code execution on every later session, the reads serve the principal's doctrine and preference files, and a
 * LAN peer under LIFEOS_PULSE_BIND_ALL has no sign-in to pass.
 */
export async function handleRequest(req: Request, pathname: string, peerAddress?: string | null): Promise<Response | null> {
  if (!pathname.startsWith("/api/algorithm-tab")) return null;
  const sub = pathname.replace(/^\/api\/algorithm-tab/, "").replace(/\/$/, "");
  if (!isLoopbackPeer(peerAddress)) {
    return Response.json({ error: "algorithm-tab answers loopback peers only" }, { status: 403 });
  }
  // Hook source is written only by a process on this Mac. A loopback peer carrying X-Forwarded-For was proxied in by
  // `tailscale serve --http` from a tailnet caller, so it is refused before any other check and before the body is read.
  if (sub === "/file" && req.method === "POST" && req.headers.get("x-forwarded-for") !== null) {
    return Response.json({ error: "hook source is written only by a process on this machine, never through the tailnet proxy" }, { status: 403 });
  }
  const refusal = moduleCallerRefusal(req, peerAddress);
  if (refusal) return callerRefusedResponse(refusal);

  try {
    if (sub === "" && req.method === "GET") {
      return Response.json(await compose());
    }

    if (sub === "/file" && req.method === "GET") {
      const url = new URL(req.url);
      const id = url.searchParams.get("id") ?? "";
      const spec = CHAIN.find((s) => s.id === id);
      if (!spec) return Response.json({ error: "unknown file id" }, { status: 404 });
      let version: string | undefined;
      if (spec.id === "doctrine") {
        const v = url.searchParams.get("version");
        if (v) {
          if (!/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(v)) return Response.json({ error: "bad version" }, { status: 400 });
          version = v;
        }
      }
      const path = chainPath(spec, version);
      if (!existsSync(path)) return Response.json({ error: "file missing on disk" }, { status: 404 });
      const st = statSync(path);
      return Response.json({ id, content: await Bun.file(path).text(), mtime: st.mtime.toISOString(), editable: spec.editable && !version });
    }

    if (sub === "/file" && req.method === "POST") {
      // Replaces hook source: reached only by a loopback peer with no X-Forwarded-For (the two guards at the top of this function).
      return saveFile(await req.json());
    }

    if (sub === "/summary/regenerate" && req.method === "POST") {
      // Generation takes minutes and runs in the summary workflow; the page polls the main payload's `generating` flag.
      if (summaryRunAlive()) return Response.json({ error: "generation already in progress" }, { status: 409 });
      if (!summaryAvailable()) return Response.json({ ok: false, configured: false, reason: SUMMARY_UNAVAILABLE });
      if (!startSummaryWorkflow(true)) return Response.json({ error: "the summary workflow could not be started" }, { status: 503 });
      return Response.json({ ok: true, started: true }, { status: 202 });
    }

    return Response.json({ error: "not found" }, { status: 404 });
  } catch (e: any) {
    return Response.json({ error: String(e?.message ?? e) }, { status: 500 });
  }
}

export function health(): { running: boolean; generating: boolean } {
  return { running: state.running, generating: summaryRunAlive() };
}

/* ── CLI: the summary workflow's step ── */

if (import.meta.main) {
  const [cmd, ...flags] = process.argv.slice(2);
  if (cmd !== "regenerate") {
    console.error("usage: algorithm-tab.ts regenerate [--force]   (also reads {\"force\":true} on stdin)");
    process.exit(2);
  }
  let force = flags.includes("--force");
  if (!force && !process.stdin.isTTY) {
    try {
      // The workflow step passes its input as {"input": <workflow input>}; a bare {"force": true} works too.
      const stdin = JSON.parse((await Bun.stdin.text()) || "null") as { force?: unknown; input?: { force?: unknown } | null } | null;
      force = stdin?.input?.force === true || stdin?.force === true;
    } catch { /* no input */ }
  }
  const result = await regenerateAll(force);
  console.log(JSON.stringify(result));
  process.exit(result.ok ? 0 : 1);
}
