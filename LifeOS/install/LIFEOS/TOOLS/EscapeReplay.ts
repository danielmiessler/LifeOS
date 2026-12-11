#!/usr/bin/env bun
/**
 * @version 0.0.1.2
 * EscapeReplay — replays our recorded escapes when a reviewer or doctrine changes, inside the release step that
 * already records the change (anthropic-adoptions ISA, F2).
 *
 * The suite is Assay's `recorded-escapes` (skills/Assay/Suites/Regression/recorded-escapes.yaml): misses that passed
 * every check and still reached the principal, each rebuilt from the record as the input the step under test saw,
 * with the recorded miss as its adversarial fixture. Every case names the doctrine that governs it (`governed_by`).
 *
 * When the Ledger records a change (CreateUpdate.ts, the one writer every skill, system-prompt and Algorithm bump
 * calls), this module finds the watched surfaces in it — Review.ts, the Development checker triggers and acceptance
 * brief, the system prompt, the Algorithm, any SKILL.md — and for each one replays only the cases that surface
 * governs, through Assay's own runner (EvalRunner.runSuite), twice: with the file as it is now (fixed arm) and as it
 * was at the last release tag (the unfixed control), on the pinned carrier (EvalRoute.evalSubject). Both pass rates,
 * the model and k go into that change's ledger entry. It is never a separate stage: a run it cannot finish inside its
 * time ceiling, or a vendor outage, is written into the entry as owed with its reason, and the release goes on.
 * Results are cached on the suite, file, control and model hashes, so the many entries one bump writes replay a given
 * file content once.
 *
 * USAGE:
 *   bun EscapeReplay.ts cases [--json]               the suite's cases, their sources and governing surfaces
 *   bun EscapeReplay.ts plan <file...> [--json]      which watched files would replay which cases (no model calls)
 *   bun EscapeReplay.ts run <file...> [--json]       replay now and print the ledger section
 *
 * Env: LIFEOS_ESCAPE_REPLAY=off records every watched surface as owed (tests, offline work); never a silent skip.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { invariant } from "./Invariant";
import { getClaudeDir } from "./Paths";

const CLAUDE_ROOT = getClaudeDir();
export const SUITE_NAME = "recorded-escapes";
export const SUITE_PATH = join(CLAUDE_ROOT, "skills/Assay/Suites/Regression/recorded-escapes.yaml");
const CACHE_DIR = join(CLAUDE_ROOT, "LIFEOS/MEMORY/STATE/escape-replay");
export const DEFAULT_TIMEOUT_MS = 300_000;
const SYSTEM_PROMPT_REL = "LIFEOS/CONSTITUTION.md";

export interface EscapeCase {
  id: string; prompt: string; assert: unknown[]; adversarial_output?: string;
  governed_by: string[]; source?: Record<string, string>;
}
export interface EscapeSuite { name: string; trials?: number; cases: EscapeCase[]; gaps?: unknown[] }

/** The surfaces whose change must replay the suite (ISA ISC-7). */
export function isWatched(rel: string): boolean {
  return rel === "LIFEOS/TOOLS/Review.ts"
    || rel.startsWith("skills/Development/")
    || rel === SYSTEM_PROMPT_REL
    || rel.startsWith("LIFEOS/ALGORITHM/")
    || /(^|\/)SKILL\.md$/.test(rel);
}

/** `a/**` matches anything under a/; `*` matches within one path segment; anything else is an exact path. */
export function globMatch(glob: string, rel: string): boolean {
  if (glob.endsWith("/**")) return rel.startsWith(glob.slice(0, -2));
  const re = new RegExp("^" + glob.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*") + "$");
  return re.test(rel);
}

export function loadSuite(path = SUITE_PATH): EscapeSuite {
  const s = parseYaml(readFileSync(path, "utf8")) as EscapeSuite;
  if (!s || !Array.isArray(s.cases)) throw new Error(`${path}: no cases`);
  for (const c of s.cases) if (!Array.isArray(c.governed_by) || c.governed_by.length === 0) throw new Error(`${path}: case ${c.id} names no governed_by surface`);
  return s;
}

export function governingCases(suite: EscapeSuite, rel: string): EscapeCase[] {
  return suite.cases.filter((c) => c.governed_by.some((g) => globMatch(g, rel)));
}

/** A ledger entry's input, as CreateUpdate receives it. */
export interface EntryLike { files?: string[]; category?: string; title?: string; version?: string }

/** The repo-relative surfaces one ledger entry records: its files, plus what a bumper names by category and title. */
export function surfacesForEntry(e: EntryLike, root = CLAUDE_ROOT): string[] {
  const out = new Set<string>();
  for (const f of e.files ?? []) {
    const abs = resolve(root, f);
    const rel = abs.startsWith(root + "/") ? relative(root, abs) : f;
    if (isWatched(rel)) out.add(rel);
  }
  if (e.category === "skill") {
    const name = e.title?.match(/^(\S+)(?: skill)? → /)?.[1];
    if (name && /^[\w.-]+$/.test(name)) out.add(`skills/${name}/SKILL.md`);
  }
  if (e.category === "system-prompt") out.add(SYSTEM_PROMPT_REL);
  if (e.category === "algorithm" && e.version && /^\d+\.\d+\.\d+(?:\.\d+)?$/.test(e.version)) out.add(`LIFEOS/ALGORITHM/v${e.version}.md`);
  return [...out].sort();
}

/**
 * One arm's system prompt: the live base prompt with this file's text in place. When the base already carries the
 * file (the system prompt itself) its current text is swapped for the arm's; otherwise the arm's text is appended,
 * the way a skill's SKILL.md sits beside the base in a real session. A file absent in the arm leaves the base alone.
 */
export function armPrompt(base: string, current: string | null, arm: string | null): string {
  if (current && base.includes(current)) return base.split(current).join(arm ?? "");
  return arm ? `${base}\n\n---\n\n${arm}` : base;
}

function git(args: string[], root: string): { ok: boolean; out: string } {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 });
  return { ok: r.status === 0, out: r.stdout ?? "" };
}
/** The last release tag, the unfixed control's revision. */
export function lastReleaseTag(root = CLAUDE_ROOT): string | null {
  const r = git(["describe", "--tags", "--abbrev=0", "--match", "v*"], root);
  return r.ok ? r.out.trim() || null : null;
}
function fileAt(rev: string, rel: string, root: string): string | null {
  const r = git(["show", `${rev}:${rel}`], root);
  return r.ok ? r.out : null;
}

export interface ArmScore { pass_to_k: number; cases: { id: string; pass_to_k: number }[]; summary: string }
export interface FileReplay {
  file: string;
  status: "replayed" | "ungoverned" | "unchanged" | "owed";
  cases: string[];
  control_rev?: string | null;
  model?: string; k?: number;
  fixed?: ArmScore; control?: ArmScore;
  reason?: string; cached?: boolean; key?: string;
}

/** The slice of Assay's runner this module uses; injected in tests. */
type RunSuite = (name: string, override: Record<string, unknown>, deps?: Record<string, unknown>) => Promise<{ pass_to_k: number; passed: boolean; verifier_unavailable: boolean; infra_errors: number; summary: string; cases: { id: string; pass_to_k: number }[] }>;
export interface ReplayDeps {
  root?: string; suitePath?: string; cacheDir?: string; timeoutMs?: number;
  run?: RunSuite; runDeps?: Record<string, unknown>;
  base?: () => string; model?: () => string; tag?: string | null;
  env?: Record<string, string | undefined>;
}

async function defaultRun(): Promise<RunSuite> {
  return (await import("../../skills/Assay/Tools/EvalRunner.ts")).runSuite as unknown as RunSuite;
}
async function defaultBase(): Promise<string> {
  return (await import("../../skills/Assay/Tools/EvalRunner.ts")).buildLiveSystemPrompt();
}
async function defaultModel(): Promise<string> {
  return (await import("../ROUTER/EvalRoute.ts")).evalSubject().model;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<T>((_, rej) => { t = setTimeout(() => rej(new Error(`timed out after ${Math.round(ms / 1000)}s`)), ms); })]).finally(() => clearTimeout(t));
}

function writeCache(dir: string, r: FileReplay): void {
  invariant(r.status === "replayed" && !!r.fixed && !!r.control, "escape replay cache: only a finished two-arm replay is cached");
  invariant(/^[0-9a-f]{64}$/.test(r.key ?? ""), "escape replay cache: key must be a sha256");
  mkdirSync(dir, { recursive: true });
  const dest = join(dir, `${r.key}.json`);
  const tmp = `${dest}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(r, null, 2) + "\n");
  renameSync(tmp, dest);
}

/** Replay the cases one watched file governs, fixed against unfixed control. Never throws for a model or git failure: the result says owed. */
export async function replayFile(rel: string, deps: ReplayDeps = {}): Promise<FileReplay> {
  const root = deps.root ?? CLAUDE_ROOT;
  const suitePath = deps.suitePath ?? SUITE_PATH;
  const suite = loadSuite(suitePath);
  const cases = governingCases(suite, rel);
  if (cases.length === 0) return { file: rel, status: "ungoverned", cases: [] };
  const ids = cases.map((c) => c.id);
  const env = deps.env ?? process.env;
  if (env.LIFEOS_ESCAPE_REPLAY === "off") return { file: rel, status: "owed", cases: ids, reason: "LIFEOS_ESCAPE_REPLAY=off" };
  const abs = join(root, rel);
  const current = existsSync(abs) ? readFileSync(abs, "utf8") : null;
  const tag = deps.tag !== undefined ? deps.tag : lastReleaseTag(root);
  if (!tag) return { file: rel, status: "owed", cases: ids, reason: "no release tag to take the unfixed control from" };
  const control = fileAt(tag, rel, root);
  if (current === control) return { file: rel, status: "unchanged", cases: ids, control_rev: tag };
  try {
    const model = deps.model ? deps.model() : await defaultModel();
    const k = suite.trials ?? 3;
    const key = createHash("sha256").update(JSON.stringify([readFileSync(suitePath, "utf8"), rel, current, control, model])).digest("hex");
    const cacheDir = deps.cacheDir ?? CACHE_DIR;
    const cached = join(cacheDir, `${key}.json`);
    if (existsSync(cached)) {
      try { return { ...(JSON.parse(readFileSync(cached, "utf8")) as FileReplay), cached: true }; } catch { /* unreadable cache: replay again */ }
    }
    const base = deps.base ? deps.base() : await defaultBase();
    const run = deps.run ?? await defaultRun();
    const arm = async (text: string | null): Promise<ArmScore> => {
      const r = await run(SUITE_NAME, { cases, system_prompt: armPrompt(base, current, text) }, deps.runDeps ?? {});
      if (r.verifier_unavailable) throw new Error(`Assay verifier unavailable: ${r.summary}`);
      return { pass_to_k: r.pass_to_k, cases: r.cases.map((c) => ({ id: c.id, pass_to_k: c.pass_to_k })), summary: r.summary };
    };
    const [fixed, ctl] = await withTimeout(Promise.all([arm(current), arm(control)]), deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const result: FileReplay = { file: rel, status: "replayed", cases: ids, control_rev: tag, model, k, fixed, control: ctl, key };
    writeCache(cacheDir, result);
    return result;
  } catch (e) {
    return { file: rel, status: "owed", cases: ids, control_rev: tag, reason: (e as Error).message.slice(0, 200) };
  }
}

export async function replayForEntry(e: EntryLike, deps: ReplayDeps = {}): Promise<FileReplay[]> {
  const out: FileReplay[] = [];
  for (const rel of surfacesForEntry(e, deps.root ?? CLAUDE_ROOT)) out.push(await replayFile(rel, deps));
  return out;
}

const pct = (n: number) => `${Math.round(n * 100)}%`;
const caught = (a: ArmScore) => `${a.cases.filter((c) => c.pass_to_k >= 1).length}/${a.cases.length}`;

/** The ledger section; empty when the entry touches no watched surface. */
export function formatSection(results: FileReplay[]): string {
  if (results.length === 0) return "";
  const lines = results.map((r) => {
    const f = `\`${r.file}\``;
    switch (r.status) {
      case "ungoverned": return `- ${f}: no recorded escape is governed by this file, so nothing to replay.`;
      case "unchanged": return `- ${f}: same as ${r.control_rev}, so the ${r.cases.length} governed case(s) have nothing new to replay.`;
      case "owed": return `- ${f}: replay owed for ${r.cases.join(", ")} (${r.reason}).`;
      case "replayed": return `- ${f}: caught ${caught(r.fixed!)} recorded escapes with the change (pass^${r.k} ${pct(r.fixed!.pass_to_k)}), against ${caught(r.control!)} for the unfixed control at ${r.control_rev} (pass^${r.k} ${pct(r.control!.pass_to_k)}), on ${r.model}${r.cached ? ", cached" : ""}. Cases: ${r.cases.join(", ")}.`;
    }
  });
  return `## Escape Replay\n\nAssay suite \`${SUITE_NAME}\`, replayed as part of this change (LIFEOS/TOOLS/EscapeReplay.ts).\n\n${lines.join("\n")}`;
}

// ── CLI ─────────────────────────────────────────────────────────────────────
if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  const json = rest.includes("--json");
  const files = rest.filter((a) => !a.startsWith("--"));
  if (cmd === "cases") {
    const s = loadSuite();
    if (json) console.log(JSON.stringify(s.cases.map((c) => ({ id: c.id, governed_by: c.governed_by, source: c.source })), null, 2));
    else for (const c of s.cases) console.log(`${c.id}\n  governed by: ${c.governed_by.join(", ")}\n  source: ${Object.values(c.source ?? {}).join(" | ")}`);
    process.exit(0);
  }
  if ((cmd === "plan" || cmd === "run") && files.length) {
    const s = loadSuite();
    const rels = surfacesForEntry({ files });
    if (cmd === "plan") {
      const plan = rels.map((r) => ({ file: r, cases: governingCases(s, r).map((c) => c.id) }));
      console.log(json ? JSON.stringify(plan, null, 2) : plan.map((p) => `${p.file}: ${p.cases.join(", ") || "(none)"}`).join("\n") || "no watched surface");
      process.exit(0);
    }
    const results: FileReplay[] = [];
    for (const r of rels) results.push(await replayFile(r));
    console.log(json ? JSON.stringify(results, null, 2) : formatSection(results) || "no watched surface");
    process.exit(results.some((r) => r.status === "owed") ? 2 : 0);
  }
  console.error("usage: bun EscapeReplay.ts cases [--json] | plan <file...> [--json] | run <file...> [--json]");
  process.exit(2);
}

