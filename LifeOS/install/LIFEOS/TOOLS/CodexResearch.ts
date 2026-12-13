#!/usr/bin/env bun
/**
 * @version 1.0.0.0
 * CodexResearch: one research call through `codex exec` with live web search, for the CodexResearcher agent and the
 * Research skill. The query comes on stdin (a quoted heredoc, so the shell never reads it) and the answer goes to stdout.
 *
 * It holds what the agent's shell block used to hold by hand (Harness model usage ISA ISC-17, 2026-12-09):
 * - an isolated codex home holding only the sign-in link, so the LifeOS-for-Codex mount never loads (public issue #2538),
 *   removed on every exit, a signal or a timeout included;
 * - the child's environment from the codex allowlist (CodexChildEnv), never a copy of this process's;
 * - shell tools off and every surface research does not use off (public issue #2649), with `code_mode_host` kept on
 *   because codex runs web search through it; live web search and `approval_policy="never"` set by name.
 *
 *   bun ~/.claude/LIFEOS/TOOLS/CodexResearch.ts <<'QUERY_<nonce>'
 *   <query>
 *   QUERY_<nonce>
 */
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildIsolatedHome, removeIsolatedHomeSync } from "../ASSAY/AgenticJudge";
import { codexHomesRoot } from "./lib/CacheDir";
import { codexChildEnv } from "./lib/CodexChildEnv";
import { CODEX_TEXT_ONLY_FEATURES_OFF } from "./Inference";
import { CROSS_VENDOR } from "./models";

/** Research uses web search, which runs through code_mode_host, so that one stays on; every other text-only surface is off. */
export const RESEARCH_FEATURES_OFF = CODEX_TEXT_ONLY_FEATURES_OFF.filter((f) => f !== "code_mode_host");
const TIMEOUT_MS = 20 * 60_000;
/** A research home older than this was left by a call that died before its cleanup ran (47 such on 2026-12-09). */
const STALE_HOME_MS = 24 * 60 * 60_000;

/** Removes research homes older than a day. Each holds only a link to the sign-in, so removing one loses nothing. */
export function sweepStaleHomes(root: string, now = Date.now()): number {
  let n = 0;
  for (const name of (() => { try { return readdirSync(root); } catch { return []; } })()) {
    if (!name.startsWith("codexresearcher-")) continue;
    const p = join(root, name);
    try { const st = lstatSync(p); if (st.isDirectory() && now - st.mtimeMs > STALE_HOME_MS) { removeIsolatedHomeSync(p); n++; } } catch { /* gone */ }
  }
  return n;
}

/** The argv for one research call. Pure. */
export function researchArgv(codex: string, model: string, finalFile: string, cwd: string): string[] {
  return [codex, "exec", "--sandbox", "read-only",
    "-c", 'web_search="live"', "-c", 'approval_policy="never"',
    "--disable", "shell_tool", "--disable", "unified_exec", "--disable", "shell_snapshot",
    ...RESEARCH_FEATURES_OFF.flatMap((f) => ["-c", `features.${f}=false`]),
    "--model", model, "-c", "model_reasoning_effort=high",
    "--strict-config", "--skip-git-repo-check", "--ephemeral", "--cd", cwd, "-o", finalFile, "-"];
}

async function main(): Promise<number> {
  const query = await new Response(Bun.stdin.stream()).text();
  if (!query.trim()) { console.error("CodexResearch: the query goes on stdin"); return 2; }
  const model = CROSS_VENDOR.codexResearcher;
  if (!model) { console.error("CodexResearch: CROSS_VENDOR.codexResearcher is not set in models.ts"); return 2; }
  const codex = Bun.which("codex");
  if (!codex) { console.error("CodexResearch: codex is not installed"); return 3; }
  sweepStaleHomes(codexHomesRoot());
  const home = await buildIsolatedHome(join(codexHomesRoot(), `codexresearcher-${process.pid}`));
  const work = realpathSync(mkdtempSync(join(tmpdir(), "codex-research-")));
  const finalFile = join(work, "answer.md");
  let child: ReturnType<typeof spawn> | null = null;
  const cleanup = () => {
    try { if (child?.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ }
    try { removeIsolatedHomeSync(home); } catch { /* the next run's prune removes it */ }
    try { rmSync(work, { recursive: true, force: true }); } catch { /* the OS clears it */ }
  };
  process.once("exit", cleanup);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(sig, () => { cleanup(); process.exit(130); });
  const env = codexChildEnv(process.env, { home, authConfigured: existsSync(join(home, "auth.json")) });
  const argv = researchArgv(codex, model, finalFile, work);
  child = spawn(argv[0]!, argv.slice(1), { cwd: work, env, detached: true, stdio: ["pipe", "ignore", "pipe"] });
  child.stdin!.end(query);
  let err = "";
  child.stderr!.on("data", (b: Buffer) => { err = (err + b.toString()).slice(-8_000); });
  const timer = setTimeout(() => { try { process.kill(-child!.pid!, "SIGTERM"); } catch { /* gone */ } }, TIMEOUT_MS);
  const code: number | null = await new Promise((res) => { child!.once("exit", (c) => res(c)); child!.once("error", () => res(null)); });
  clearTimeout(timer);
  let answer = "";
  try { answer = readFileSync(finalFile, "utf8"); } catch { /* none written */ }
  if (code !== 0 || !answer.trim()) { console.error(`CodexResearch: codex exited ${code} with no answer. ${err.trim().split("\n").pop() ?? ""}`); return 1; }
  process.stdout.write(answer.endsWith("\n") ? answer : `${answer}\n`);
  return 0;
}

if (import.meta.main) process.exit(await main());
