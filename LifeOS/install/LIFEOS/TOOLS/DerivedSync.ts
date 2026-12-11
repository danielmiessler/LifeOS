#!/usr/bin/env bun
/**
 * @version 1.0.4.0 (2026-10-14: watches every DeriveDenyHashes input via denyHashInputs())
 * DerivedSync.ts - Detect manual USER source edits and regenerate derived LifeOS artifacts.
 *
 * No-op runs are intentionally silent because launchd WatchPaths can fire often.
 *
 * The Pulse Data Plane page rebuilds this used to trigger were retired on 2026-10-14:
 * nothing had rendered their output since Pulse's pages moved to the Next app.
 */

import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, type PlatformPath } from "node:path";
import { homedir } from "node:os";
import { mirrorAll } from "./HeaderMirror";
import { getClaudeDir } from "./Paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord
import { denyHashInputs, isDenyHashInput } from "./DeriveDenyHashes";
import { isWithin, nativePath } from "../../hooks/lib/portable-path";

type SpawnReadable = ReadableStream<Uint8Array> | null;
type SpawnProcess = {
  stdout: SpawnReadable;
  stderr: SpawnReadable;
  exited: Promise<number>;
  kill: (signal?: string) => void;
};
type SpawnOptions = {
  stdout?: "pipe" | "ignore" | "inherit";
  stderr?: "pipe" | "ignore" | "inherit";
};

declare const Bun: {
  spawn: (cmd: string[], opts?: SpawnOptions) => SpawnProcess;
};

type StateFile = {
  fileHashes: Record<string, string>;
  lastRun: string;
};

type ActionKind = "telos-summary" | "lifeos-state" | "deny-hashes" | "interview-due";

export type PlannedAction = {
  kind: ActionKind;
  cmd: string[];
  timeoutMs: number;
  triggeredBy: string[];
};

type ActionLog = {
  cmd: string;
  exit: number | null;
  ms: number;
};

type ActionResult = {
  log: ActionLog;
  ok: boolean;
  error?: string;
};

type JsonLogLine = {
  ts: string;
  changed: string[];
  actions: ActionLog[];
  dryRun: boolean;
  error?: string;
};

type RunSummary = {
  changed: string[];
  actions: ActionLog[];
  dryRun: boolean;
  ts: string;
};

const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir();
const CLAUDE_DIR = getClaudeDir();
const LIFEOS_DIR = join(CLAUDE_DIR, "LIFEOS");
const USER_DIR = join(LIFEOS_DIR, "USER");
const TOOLS_DIR = join(LIFEOS_DIR, "TOOLS");
const STATE_DIR = join(LIFEOS_DIR, "MEMORY", "STATE");
const OBSERVABILITY_DIR = join(LIFEOS_DIR, "MEMORY", "OBSERVABILITY");
const STATE_PATH = join(STATE_DIR, "derived-sync.json");
const LOCK_PATH = join(STATE_DIR, "derived-sync.lock");
const LOG_PATH = join(OBSERVABILITY_DIR, "derived-sync.jsonl");
const LOCK_STALE_MS = 5 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 30 * 1000;

function usage(): string {
  return [
    "DerivedSync.ts",
    "  --dry-run  Print detected changes and planned actions, then exit without writes",
    "  --status   Print state-file age, watched-file count, and last run summary",
    "  --force    Treat every watched source as changed",
  ].join("\n");
}

function sourcePath(...parts: string[]): string {
  return join(USER_DIR, ...parts);
}

function existingFile(path: string): string[] {
  if (!existsSync(path)) return [];
  const stat = statSync(path);
  if (stat.isFile()) return [path];
  return [];
}

function existingMarkdownFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const stat = statSync(dir);
  if (!stat.isDirectory()) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .map((name) => join(dir, name))
    .filter((path) => {
      const stat = statSync(path);
      return stat.isFile();
    });
}

export function watchedSourceFiles(): string[] {
  const files = [
    ...existingFile(sourcePath("TELOS", "TELOS.md")),
    ...existingMarkdownFiles(sourcePath("TELOS", "IDEAL_STATE")),
    ...existingMarkdownFiles(sourcePath("TELOS", "CURRENT_STATE")),
    ...existingFile(sourcePath("PRINCIPAL", "PRINCIPAL_IDENTITY.md")),
    ...existingFile(sourcePath("PRINCIPAL", "PRINCIPAL_MEMORY.md")),
    ...existingFile(sourcePath("PRINCIPAL", "RESUME.md")),
    ...existingFile(sourcePath("PRINCIPAL", "WRITINGSTYLE.md")),
    ...existingFile(sourcePath("PRINCIPAL", "PRONUNCIATIONS.json")),
    ...existingFile(sourcePath("DIGITAL_ASSISTANT", "DA_IDENTITY.md")),
    ...existingFile(sourcePath("DIGITAL_ASSISTANT", "DA_MEMORY.md")),
    ...existingFile(sourcePath("CONTACTS.md")),
    ...existingFile(sourcePath("PROJECTS.md")),
    ...existingFile(sourcePath("DEFINITIONS.md")),
    ...existingFile(sourcePath("CANONICAL_CONTENT.md")),
    ...existingFile(sourcePath("CONFIG", "PREFERENCES.md")),
    // Every input of the salted-hash leak filter, from DeriveDenyHashes own list:
    // a hand list here missed private identity, gear, network and the passphrase-class values.
    ...denyHashInputs(),
  ];

  const unique = new Set<string>();
  files.forEach((file) => {
    if (!isWithin(file, sourcePath("Backups")) && !isWithin(file, sourcePath("Archive"))) {
      unique.add(file);
    }
  });

  // Loop prevention invariant: derived outputs are never in this structural watch list.
  unique.delete(sourcePath("TELOS", "PRINCIPAL_TELOS.md"));
  unique.delete(sourcePath("TELOS", "LIFEOS_STATE.json"));
  unique.delete(sourcePath("SECURITY", "DENY_HASHES.json"));
  const sorted: string[] = [];
  unique.forEach((path) => sorted.push(path));
  return sorted.sort();
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function currentHashes(paths: string[]): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const path of paths) {
    hashes[path] = sha256(path);
  }
  return hashes;
}

function readState(): StateFile | null {
  if (!existsSync(STATE_PATH)) return null;
  const raw = readFileSync(STATE_PATH, "utf-8");
  const parsed = JSON.parse(raw) as Partial<StateFile>;
  if (!parsed.fileHashes || typeof parsed.lastRun !== "string") {
    throw new Error(`invalid state file at ${STATE_PATH}`);
  }
  return { fileHashes: parsed.fileHashes, lastRun: parsed.lastRun };
}

function writeState(state: StateFile): void {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + "\n");
}

function changedFiles(state: StateFile | null, hashes: Record<string, string>, force: boolean): string[] {
  const previous = state?.fileHashes ?? {};
  const paths = new Set([...Object.keys(previous), ...Object.keys(hashes)]);
  return [...paths].sort().filter((path) => force || previous[path] !== hashes[path]);
}

function isTelosSource(path: string): boolean {
  return path === sourcePath("TELOS", "TELOS.md");
}

function isStateSource(path: string, paths: PlatformPath): boolean {
  return ["IDEAL_STATE", "CURRENT_STATE"].some((dir) => {
    const root = sourcePath("TELOS", dir);
    return isWithin(path, root, paths) && !isWithin(root, path, paths);
  });
}

/** Inputs DeriveDenyHashes.ts reads (its own declared list): a change means the salted-hash leak
 * filter must regenerate so new contacts/domains/hostnames/passphrases become covered. */
function isDenyCorpusSource(path: string): boolean {
  return isDenyHashInput(path);
}

/** The regenerations a set of changed watched sources calls for, in run order.
 *  Children launch on process.execPath, the bun that started DerivedSync, so a launcher with no bun on PATH
 *  (a systemd user unit, say) still works (public issue #2356, @MatiasBarboza). */
export function plannedActions(changed: string[], paths: PlatformPath = nativePath): PlannedAction[] {
  const actions: PlannedAction[] = [];
  const telosSources = changed.filter(isTelosSource);
  const stateSources = changed.filter((path) => isStateSource(path, paths));

  if (telosSources.length > 0) {
    actions.push({
      kind: "telos-summary",
      cmd: [process.execPath, join(TOOLS_DIR, "GenerateTelosSummary.ts")],
      timeoutMs: DEFAULT_TIMEOUT_MS,
      triggeredBy: telosSources,
    });
  }

  if (stateSources.length > 0) {
    actions.push({
      kind: "lifeos-state",
      cmd: [process.execPath, join(TOOLS_DIR, "UpdateLifeosState.ts")],
      timeoutMs: DEFAULT_TIMEOUT_MS,
      triggeredBy: stateSources,
    });
  }

  const denyCorpus = changed.filter(isDenyCorpusSource);
  if (denyCorpus.length > 0) {
    actions.push({
      kind: "deny-hashes",
      cmd: [process.execPath, join(TOOLS_DIR, "DeriveDenyHashes.ts")],
      timeoutMs: DEFAULT_TIMEOUT_MS,
      triggeredBy: denyCorpus,
    });
  }

  // An interview stamps `last_reviewed` on USER markdown, so any such edit recomputes the
  // statusline's "Interview due" verdict, last, after the derived files it reads are current.
  const reviewable = changed.filter((p) => isWithin(p, USER_DIR, paths) && p.endsWith(".md"));
  if (reviewable.length > 0) {
    actions.push({
      kind: "interview-due",
      cmd: [process.execPath, join(TOOLS_DIR, "InterviewDue.ts")],
      timeoutMs: DEFAULT_TIMEOUT_MS,
      triggeredBy: reviewable,
    });
  }

  return actions;
}

function shellCommand(cmd: string[]): string {
  return cmd.map((part) => (part.includes(" ") ? JSON.stringify(part) : part)).join(" ");
}

async function streamText(stream: SpawnReadable): Promise<string> {
  if (!stream) return "";
  return new Response(stream).text();
}

async function runAction(action: PlannedAction): Promise<ActionResult> {
  const started = Date.now();
  const proc = Bun.spawn(action.cmd, { stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGTERM");
  }, action.timeoutMs);

  const stdoutPromise = streamText(proc.stdout);
  const stderrPromise = streamText(proc.stderr);
  const exit = await proc.exited;
  clearTimeout(timer);

  const stdout = await stdoutPromise;
  const stderr = await stderrPromise;
  const ms = Date.now() - started;
  const log = { cmd: shellCommand(action.cmd), exit, ms };
  if (timedOut) {
    const detail = stderr.trim() || stdout.trim() || "no child output";
    return { log, ok: false, error: `timeout after ${action.timeoutMs}ms for ${shellCommand(action.cmd)}: ${detail}` };
  }
  if (exit !== 0) {
    const detail = stderr.trim() || stdout.trim() || "no child output";
    return { log, ok: false, error: `exit ${exit} for ${shellCommand(action.cmd)} after ${ms}ms: ${detail}` };
  }
  return { log, ok: true };
}

function appendLog(line: JsonLogLine): void {
  mkdirSync(OBSERVABILITY_DIR, { recursive: true });
  appendFileSync(LOG_PATH, JSON.stringify(line) + "\n");
}

function acquireLock(): boolean {
  mkdirSync(STATE_DIR, { recursive: true });
  try {
    writeFileSync(LOCK_PATH, `${process.pid}\n${new Date().toISOString()}\n`, { flag: "wx" });
    return true;
  } catch (err) {
    if (!existsSync(LOCK_PATH)) return false;
    const ageMs = Date.now() - statSync(LOCK_PATH).mtimeMs;
    if (ageMs <= LOCK_STALE_MS) return false;
    rmSync(LOCK_PATH, { force: true });
    writeFileSync(LOCK_PATH, `${process.pid}\n${new Date().toISOString()}\n`, { flag: "wx" });
    return true;
  }
}

function releaseLock(): void {
  rmSync(LOCK_PATH, { force: true });
}

function printDryRun(changed: string[], actions: PlannedAction[]): void {
  console.log(`changed: ${changed.length}`);
  for (const path of changed) {
    console.log(`  ${path}`);
  }
  console.log(`planned actions: ${actions.length}`);
  for (const action of actions) {
    console.log(`  ${shellCommand(action.cmd)}`);
  }
}

function newestLogLine(): RunSummary | null {
  if (!existsSync(LOG_PATH)) return null;
  const lines = readFileSync(LOG_PATH, "utf-8").trim().split("\n").filter(Boolean);
  const last = lines[lines.length - 1];
  if (!last) return null;
  return JSON.parse(last) as RunSummary;
}

function printStatus(): void {
  const state = readState();
  const watched = watchedSourceFiles();
  if (!state) {
    console.log(`state: missing at ${STATE_PATH}`);
  } else {
    const ageMs = Date.now() - Date.parse(state.lastRun);
    console.log(`state: ${STATE_PATH}`);
    console.log(`state age ms: ${Number.isFinite(ageMs) ? ageMs : "unknown"}`);
    console.log(`last run: ${state.lastRun}`);
  }
  console.log(`watched files: ${watched.length}`);
  const summary = newestLogLine();
  if (summary) {
    console.log(`last log: ${summary.ts} changed=${summary.changed.length} actions=${summary.actions.length} dryRun=${summary.dryRun}`);
  } else {
    console.log("last log: none");
  }
}

async function runSync(dryRun: boolean, force: boolean): Promise<number> {
  // Mirror frontmatter facts into auto-loaded bodies BEFORE hashing, so the mirror write never re-triggers a run.
  if (!dryRun) mirrorAll();
  const state = readState();
  const watched = watchedSourceFiles();
  const hashes = currentHashes(watched);
  const changed = changedFiles(state, hashes, force);
  const actions = plannedActions(changed);

  if (dryRun) {
    printDryRun(changed, actions);
    return 0;
  }

  if (changed.length === 0) return 0;

  const actionLogs: ActionLog[] = [];
  const failedActionSources = new Set<string>();
  let hadFailure = false;

  for (const action of actions) {
    try {
      const result = await runAction(action);
      actionLogs.push(result.log);
      if (!result.ok) {
        hadFailure = true;
        // A failed action keeps its sources' previous hashes, so the next run retries it.
        for (const source of action.triggeredBy) {
          failedActionSources.add(source);
        }
        console.error(`[DerivedSync] action failed: ${result.error ?? "unknown action failure"}`);
      }
    } catch (err) {
      hadFailure = true;
      for (const source of action.triggeredBy) {
        failedActionSources.add(source);
      }
      const ms = 0;
      actionLogs.push({ cmd: shellCommand(action.cmd), exit: null, ms });
      console.error(`[DerivedSync] action failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const previousHashes = state?.fileHashes ?? {};
  const nextHashes: Record<string, string> = {};
  for (const path of new Set([...watched, ...failedActionSources])) {
    if (failedActionSources.has(path)) {
      if (previousHashes[path]) nextHashes[path] = previousHashes[path];
    } else {
      nextHashes[path] = hashes[path];
    }
  }

  const lastRun = new Date().toISOString();
  writeState({ fileHashes: nextHashes, lastRun });
  appendLog({ ts: lastRun, changed, actions: actionLogs, dryRun: false });
  return hadFailure ? 1 : 0;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const allowed = new Set(["--dry-run", "--status", "--force", "--help"]);
  for (const arg of args) {
    if (!allowed.has(arg)) {
      console.error(usage());
      process.exit(2);
    }
  }

  if (args.includes("--help")) {
    console.log(usage());
    return;
  }

  if (args.includes("--status")) {
    printStatus();
    return;
  }

  if (!acquireLock()) return;
  // Compute the exit code inside try/finally, then exit AFTER releasing the lock.
  // Calling process.exit() inside the try would skip the finally and leak the lockfile.
  let exitCode = 0;
  try {
    exitCode = await runSync(args.includes("--dry-run"), args.includes("--force"));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    appendLog({ ts: new Date().toISOString(), changed: [], actions: [], dryRun: args.includes("--dry-run"), error: message });
    console.error(`[DerivedSync] Fatal: ${message}`);
    exitCode = 1;
  } finally {
    releaseLock();
  }
  process.exit(exitCode);
}

if (import.meta.main) await main();
