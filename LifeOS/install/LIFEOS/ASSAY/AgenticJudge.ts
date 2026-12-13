/**
 * AgenticJudge — Assay's one read-only, file-reading judge transport (AssaySystem.md § One eval system).
 * JudgeCall.ts covers judges that answer from text handed to them; this covers judges that must open files
 * themselves. The caller passes the prompt, the directory the judge works in, a strict JSON schema and a model
 * (a registry name or an id). The transport owns the sandboxed run: a read-only sandbox, no session persisted,
 * a private CLI home so the judge shares none of the host install's persona or hooks, the schema enforced by the
 * CLI, and a kill timer. Model ids come from LIFEOS/TOOLS/models.ts, never from this file.
 *
 * Moved here from CrossVendorAudit.ts (2026-10-13) so every eval that needs an agentic judge gets this one.
 * Only an OpenAI model has an agentic transport today; any other vendor returns an honest `ok: false`.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { inferenceDisabledBy } from '../TOOLS/Inference';
import { codexHomesRoot } from '../TOOLS/lib/CacheDir';
import { codexChildEnv } from '../TOOLS/lib/CodexChildEnv';
import { loadRegistry } from './Assay.ts';

/** The registry name used when a caller names no model: the OpenAI lane in models.ts. */
export const DEFAULT_AGENTIC_MODEL = 'astra';
/** The CLI falls back to no reasoning without a config file, and the private home has none, so effort is pinned on the command line. */
export const DEFAULT_AGENTIC_EFFORT = 'low';
export const DEFAULT_AGENTIC_TIMEOUT_MS = 300_000;

// ---- Binary and private home ------------------------------------------------------------------------------

/** Resolve the CLI robustly: env override, then PATH, then common install dirs (public issue #1500: one hard-coded path silently skipped audits). */
export function resolveAgenticBin(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  require('../TOOLS/LoadSecrets.ts');
  const override = env.CODEX_BIN;
  if (override && existsSync(override)) return override;
  const fromPath = Bun.which('codex');
  if (fromPath) return fromPath;
  const candidates = [join(home, '.bun', 'bin', 'codex'), '/opt/homebrew/bin/codex', '/usr/local/bin/codex'];
  return candidates.find((p) => existsSync(p)) ?? join(home, '.bun', 'bin', 'codex');
}

/**
 * Give each judge process its own private CLI home under the mode-0700 cache root. The judge must
 * start without the operator's interactive instructions and hooks.
 */
export function isolatedHomePath(prefix: string, pid = process.pid, homesRoot = codexHomesRoot()): string {
  return join(homesRoot, `${prefix}-${pid}`);
}

export function newIsolatedHomePath(prefix: string, homesRoot = codexHomesRoot()): string {
  return `${isolatedHomePath(prefix, process.pid, homesRoot)}-${crypto.randomUUID().slice(0, 8)}`;
}

export async function removeIsolatedHome(home: string): Promise<void> {
  // Bun 1.3 on macOS can return EFAULT recursively removing a directory holding the external auth symlink.
  // Removing the link never touches the credential it points at.
  try { await unlink(join(home, 'auth.json')); } catch { /* absent auth is valid */ }
  await rm(home, { recursive: true, force: true });
}

export function removeIsolatedHomeSync(home: string): void {
  try { unlinkSync(join(home, 'auth.json')); } catch { /* absent auth is valid */ }
  rmSync(home, { recursive: true, force: true });
}

async function pruneDeadHomes(root: string): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const match = /^(?:audit|judge|inference)-([1-9]\d*)(?:-[0-9a-fA-F]{8})?$/.exec(entry.name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff || pid === process.pid) continue;
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        const stale = join(root, entry.name);
        try {
          if (lstatSync(stale).isDirectory()) await removeIsolatedHome(stale);
        } catch { /* another run may have pruned it */ }
      }
    }
  }
}

/**
 * Builds one process's private home without touching another run's. Auth is SYMLINKED, never copied, so no
 * credential is duplicated onto disk; absent auth means the user authenticates by API key, which the env carries.
 */
export async function buildIsolatedHome(home: string, realAuth = join(homedir(), '.codex', 'auth.json')): Promise<string> {
  await pruneDeadHomes(dirname(home));
  await removeIsolatedHome(home);
  // Finish creating the home in one turn so signal cleanup cannot race its creation.
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (existsSync(realAuth)) symlinkSync(realAuth, join(home, 'auth.json'));
  return home;
}

// Linux process-group teardown and Windows tree handling are pending platform tests.
const detached = process.platform === 'darwin';
const KILL_GRACE_MS = 5_000;
const terminationSignals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
const exitCleanups = new Set<() => void>();

function runExitCleanup(): void {
  // Home owners register before their children, so stop each child before removing its home.
  for (const cleanup of [...exitCleanups].reverse()) cleanup();
}

function removeExitHandlers(): void {
  process.off('exit', runExitCleanup);
  if (detached) for (const signal of terminationSignals) process.off(signal, handleSignal);
}

function handleSignal(signal: NodeJS.Signals): void {
  try {
    runExitCleanup();
  } finally {
    exitCleanups.clear();
    removeExitHandlers();
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  }
}

function registerExitCleanup(cleanup: () => void): () => void {
  if (exitCleanups.size === 0) {
    process.on('exit', runExitCleanup);
    if (detached) for (const signal of terminationSignals) process.on(signal, handleSignal);
  }
  exitCleanups.add(cleanup);
  return () => {
    if (exitCleanups.delete(cleanup) && exitCleanups.size === 0) removeExitHandlers();
  };
}

export function installAgenticHomeCleanup(home: string): () => void {
  return registerExitCleanup(() => {
    try { removeIsolatedHomeSync(home); } catch { /* best effort */ }
  });
}

function trackChild(proc: ChildProcess): (onStopped: () => void) => void {
  const groupPid = detached ? proc.pid : undefined;
  const signalChild = (signal: NodeJS.Signals) => {
    try {
      if (groupPid === undefined) proc.kill(signal);
      else process.kill(-groupPid, signal);
    } catch { /* child may have already exited */ }
  };
  let escalation: ReturnType<typeof setTimeout> | undefined;
  let onStopped: (() => void) | undefined;
  const release = groupPid === undefined ? undefined : registerExitCleanup(() => signalChild(escalation ? 'SIGKILL' : 'SIGTERM'));
  const finish = () => {
    clearTimeout(escalation);
    escalation = undefined;
    release?.();
    const callback = onStopped;
    onStopped = undefined;
    callback?.();
  };
  proc.once('close', () => {
    if (escalation && groupPid !== undefined) {
      try {
        process.kill(-groupPid, 0);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return;
      }
    }
    finish();
  });
  return (callback) => {
    // Keep the caller's home cleanup registered through the grace period. The
    // leader can close before its descendants, so close alone may not suffice.
    onStopped = callback;
    escalation = setTimeout(() => {
      signalChild('SIGKILL');
      finish();
    }, KILL_GRACE_MS);
    signalChild('SIGTERM');
  };
}

// ---- One run ---------------------------------------------------------------------------------------------

export type AgenticRun = { stdout: string; stderr: string; code: number | null; timedOut?: boolean };
/** The injectable process boundary: tests pass a fake, production spawns the CLI. */
export type AgenticExec = (req: { bin: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string; stdin: string; timeoutMs: number }) => Promise<AgenticRun>;

export type AgenticJudgeOptions = {
  /** The whole judge prompt; piped on stdin. */
  prompt: string;
  /** The review directory. A prompt-only run gets a fresh empty directory. */
  readDir?: string;
  /** A strict JSON schema file the CLI enforces on the final answer. */
  schemaPath?: string;
  /** Or the schema itself, written into the private home for this run. `schemaPath` wins when both are given. */
  schema?: object;
  /** A registry name (a models.ts key) or a model id. Default: the OpenAI lane. */
  model?: string;
  reasoningEffort?: string;
  timeoutMs?: number;
  /** A private home the caller built and will clean (so it can run preflight in it). Absent: built and removed for this call. */
  home?: string;
  exec?: AgenticExec;
  bin?: string;
  env?: NodeJS.ProcessEnv;
  /** Whether a configured CLI auth file exists; drives the env scrub. Default: look. */
  authConfigured?: boolean;
};

export type AgenticJudgeResult = {
  ok: boolean;
  /** The CLI's stdout: the judge's final answer. Empty on failure. */
  text: string;
  /** The answer parsed as one JSON object, when it holds one. */
  json?: unknown;
  /** The model that ran: the id the CLI reported, else the requested id marked unverified. */
  model: string;
  error?: string;
  needsConsent?: true;
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
};

/** The model's id and vendor for a registry name or id; throws on a model with no agentic transport. */
export function agenticModel(name = DEFAULT_AGENTIC_MODEL): string {
  // Home-only callers (Inference) do not need the judge transports or their secret loader.
  const { judgeModelId, vendorOf } = require('./JudgeCall') as typeof import('./JudgeCall');
  const id = judgeModelId(name) ?? name;
  if (vendorOf(id) !== 'openai') throw new Error(`no agentic judge transport for ${name} (${id}, vendor ${vendorOf(id)}): only OpenAI models run through the codex transport`);
  return id;
}

/** The CLI argv for one read-only run. Pure. */
export function agenticArgs(o: { schemaPath: string; model: string; reasoningEffort?: string; readDir: string }): string[] {
  const review = JSON.stringify(o.readDir);
  return [
    'exec', '--strict-config', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--ephemeral',
    '-c', `model_reasoning_effort=${JSON.stringify(o.reasoningEffort ?? DEFAULT_AGENTIC_EFFORT)}`,
    '-c', 'approval_policy="never"', '-c', 'allow_login_shell=false', '-c', 'shell_environment_policy.inherit="none"',
    '-c', 'project_doc_max_bytes=0', '-c', 'web_search="disabled"',
    '-c', `projects={${review}={trust_level="untrusted"}}`,
    '-c', 'default_permissions="assay-judge"',
    '-c', `permissions.assay-judge.filesystem={":minimal"="read",${review}="read"}`,
    '-c', 'permissions.assay-judge.network.enabled=false',
    '--output-schema', o.schemaPath, '--model', o.model, '-',
  ];
}

/**
 * The child's environment. The CLI's auth precedence puts OPENAI_API_KEY and OPENAI_BASE_URL above its auth file,
 * so a stray key in the parent shell silently flips a subscription run to API billing; they are scrubbed only when
 * an auth file is configured (a user who authenticates solely by key keeps working). CODEX_HOME is the private home.
 */
export function agenticEnv(base: NodeJS.ProcessEnv, home: string, authConfigured: boolean): NodeJS.ProcessEnv {
  // An allowlist, not a copy of the parent: the judge's shell can read what it inherits (GHSA-c8vr-g5rg-3g85, @Steffen025).
  return codexChildEnv(base, { home, authConfigured });
}

/** The first JSON object in a text: the whole text, else the span from its first `{` to its last `}`. */
export function parseJsonObject(text: string): unknown | undefined {
  const t = text.trim();
  for (const candidate of [t, t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)]) {
    if (!candidate.startsWith('{')) continue;
    try { return JSON.parse(candidate); } catch { /* try the next span */ }
  }
  return undefined;
}

/** The model id the CLI prints in its run header (`model: <id>` on stderr), when it prints one. */
export function reportedModel(stderr: string): string | undefined {
  return stderr.match(/^model:\s*(\S+)/im)?.[1];
}

const spawnExec: AgenticExec = ({ bin, args, env, cwd, stdin, timeoutMs }) => new Promise((resolvePromise) => {
  const proc = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], env, cwd, detached });
  const stop = trackChild(proc);
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    stop(() => resolvePromise({ stdout, stderr: stderr + `\n[TIMEOUT after ${timeoutMs / 1000}s]`, code: 124, timedOut: true }));
  }, timeoutMs);
  proc.stdout.on('data', (c) => (stdout += c.toString()));
  proc.stderr.on('data', (c) => (stderr += c.toString()));
  proc.on('error', (e) => { clearTimeout(timer); if (!timedOut) resolvePromise({ stdout, stderr: stderr + String(e), code: 127 }); });
  proc.on('close', (code) => { clearTimeout(timer); if (!timedOut) resolvePromise({ stdout, stderr, code }); });
  proc.stdin.write(stdin);
  proc.stdin.end();
});

const fail = (model: string, error: string, run?: Partial<AgenticRun>): AgenticJudgeResult =>
  ({ ok: false, text: '', model, error, stdout: run?.stdout ?? '', stderr: run?.stderr ?? '', code: run?.code ?? null, timedOut: run?.timedOut ?? false });

export const AGENTIC_CONSENT_NEEDED = 'needs consent: set defaults.agentic_judge_allow_private_review to true in assay-callers.json';

export function agenticReviewAllowed(): boolean {
  try { return loadRegistry().defaults.agentic_judge_allow_private_review === true; }
  catch { return false; }
}

function reviewDirectory(candidate: string): string {
  const dir = realpathSync(candidate);
  if (!statSync(dir).isDirectory()) throw new Error('agentic judge review path must be a directory');
  for (const root of [homedir(), tmpdir()]) {
    const rel = relative(dir, realpathSync(root));
    if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) {
      throw new Error('agentic judge needs a dedicated review directory');
    }
  }
  return dir;
}

/** One agentic judge run. Never throws: a refusal, a missing CLI, a timeout or a bad exit is `ok: false` with the reason. */
export async function agenticJudge(o: AgenticJudgeOptions): Promise<AgenticJudgeResult> {
  let id: string;
  try { id = agenticModel(o.model); } catch (e) { return fail(o.model ?? DEFAULT_AGENTIC_MODEL, (e as Error).message); }
  const disabled = inferenceDisabledBy(o.env ?? process.env);
  if (disabled) return fail(`${id} (not run)`, `inference disabled in this context (LIFEOS_INFERENCE_DISABLED=${disabled})`);
  if (!o.schemaPath && !o.schema) return fail(id, 'agentic judge needs a schema or schemaPath: the answer must be schema-enforced');
  if (!agenticReviewAllowed()) return { ok: false, text: '', model: `${id} (not run)`, needsConsent: true, stdout: '', stderr: AGENTIC_CONSENT_NEEDED, code: null, timedOut: false };

  const ownsHome = !o.home;
  const home = o.home ?? newIsolatedHomePath('judge');
  const releaseHome = ownsHome ? installAgenticHomeCleanup(home) : undefined;
  let emptyReview: string | undefined;
  try {
    if (ownsHome) await buildIsolatedHome(home);
    if (o.readDir === undefined) {
      await mkdir(home, { recursive: true, mode: 0o700 });
      emptyReview = await mkdtemp(join(home, 'review-'));
    }
    const cwd = reviewDirectory(o.readDir ?? emptyReview!);
    let schemaPath = o.schemaPath;
    if (!schemaPath) {
      schemaPath = join(home, 'schema.json');
      await mkdir(home, { recursive: true });
      await writeFile(schemaPath, JSON.stringify(o.schema), 'utf8');
    }
    const authConfigured = o.authConfigured ?? existsSync(join(homedir(), '.codex', 'auth.json'));
    const run = await (o.exec ?? spawnExec)({
      bin: o.bin ?? resolveAgenticBin(),
      args: agenticArgs({ schemaPath, model: id, reasoningEffort: o.reasoningEffort, readDir: cwd }),
      env: agenticEnv(o.env ?? process.env, home, authConfigured),
      cwd,
      stdin: o.prompt,
      timeoutMs: o.timeoutMs ?? DEFAULT_AGENTIC_TIMEOUT_MS,
    });
    const model = reportedModel(run.stderr) ?? `${id} (unverified)`;
    if (run.timedOut || run.code === 124) return { ...fail(model, `timeout at ${(o.timeoutMs ?? DEFAULT_AGENTIC_TIMEOUT_MS) / 1000}s`, run), code: 124, timedOut: true };
    if (run.code !== 0) return fail(model, `exit ${run.code}: ${run.stderr.slice(0, 200)}`, run);
    return { ok: true, text: run.stdout, json: parseJsonObject(run.stdout), model, stdout: run.stdout, stderr: run.stderr, code: 0, timedOut: false };
  } catch (e) {
    return fail(id, (e as Error).message);
  } finally {
    try {
      if (ownsHome) await removeIsolatedHome(home).catch(() => { /* best effort */ });
      else if (emptyReview) await rm(emptyReview, { recursive: true, force: true }).catch(() => { /* best effort */ });
    } finally {
      releaseHome?.();
    }
  }
}

// ---- Preflight --------------------------------------------------------------------------------------------

/**
 * `codex doctor --json` reports overallStatus across install, config, auth and runtime. Fail-OPEN by design: only
 * an explicit "fail" blocks a run. If doctor cannot run or parse, proceed; a preflight must never become a new
 * failure source. 30s cap.
 */
export function agenticPreflight(home: string, bin = resolveAgenticBin()): Promise<{ healthy: boolean; summary: string }> {
  require('../TOOLS/LoadSecrets.ts');
  return new Promise((resolvePromise) => {
    const proc = spawn(bin, ['doctor', '--json'], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CODEX_HOME: home }, detached });
    const stop = trackChild(proc);
    let out = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      stop(() => resolvePromise({ healthy: true, summary: 'doctor timed out (proceeding)' }));
    }, 30_000);
    proc.stdout.on('data', (c) => (out += c.toString()));
    proc.on('close', () => {
      clearTimeout(timer);
      if (timedOut) return;
      try {
        const status = (JSON.parse(out) as { overallStatus?: string }).overallStatus ?? 'unknown';
        resolvePromise({ healthy: status !== 'fail', summary: `overallStatus=${status}` });
      } catch {
        resolvePromise({ healthy: true, summary: 'doctor unparseable (proceeding)' });
      }
    });
    proc.on('error', () => { clearTimeout(timer); if (!timedOut) resolvePromise({ healthy: true, summary: 'doctor unavailable (proceeding)' }); });
  });
}
