#!/usr/bin/env bun
/**
 * Run — the ComputerUse runner for the Claude vision leg (ClaudeLeg.ts).
 *
 * Contract (the ISA is the spec; this file implements it):
 *   - Refuses on a headless channel (exit 3). Terminal sessions only.
 *   - Refuses when the Interceptor preflight fails (exit 4): a broken evidence
 *     path is never a reason to fall back to the vision leg.
 *   - Refuses (exit 2, naming the app) when a credential-class deny entry is
 *     RUNNING, when a communications-class deny entry is the run's target, or
 *     when a visible browser tab's host matches a denied domain.
 *   - Refuses without a declared verifier (exit 5). The actor never grades itself.
 *   - Spawns `bun ClaudeLeg.ts` with an argument array: a tool-less Claude actor
 *     whose actions run through Interceptor's bridge. Its JSONL `cu_action` lines
 *     feed the step cap.
 *   - Supervises the child: step cap, wall clock, and a watcher that kills it
 *     within one poll interval when a denied app becomes visible or the
 *     frontmost app leaves the run's allowlist.
 *   - Every exit path, including aborts, runs the declared verifier and writes
 *     a run record whose `verdict` comes only from the verifier.
 *   - Voice line at start and at finish.
 *
 * Everything with machine access is injected (Providers) so the supervisor is
 * testable without a desktop. Tests: ../Tests/*.test.ts
 *
 * @version 1.0.0.0
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant";
import { getClaudeDir, lifeosPath } from "../../../LIFEOS/TOOLS/Paths";
import { getNotificationChannel } from "../../../hooks/lib/notification-channel";
import { PULSE_BASE } from "../../../LIFEOS/PULSE/endpoint";

// ── Paths ────────────────────────────────────────────────────────────────────

const HOME = homedir();
const CLAUDE_DIR = getClaudeDir();
export const SKILL_DIR = join(CLAUDE_DIR, "skills", "ComputerUse");
const USER_SKILL_DIR = lifeosPath("USER", "CUSTOMIZATIONS", "SKILLS", "ComputerUse");
export const DEFAULT_CONFIG_PATH = join(USER_SKILL_DIR, "Config.md");
export const RUNS_DIR = join(USER_SKILL_DIR, "runs");
export const CLAUDE_LEG_PATH = join(SKILL_DIR, "Tools", "ClaudeLeg.ts");

// ── Exit codes (stable; the Test Strategy depends on them) ───────────────────

export const EXIT = {
  OK: 0,
  FAIL: 1,
  DENIED: 2,
  HEADLESS: 3,
  PREFLIGHT: 4,
  NO_VERIFIER: 5,
  ABORTED: 6,
} as const;

// ── Config ───────────────────────────────────────────────────────────────────

export interface Config {
  allowFullFrames: boolean;
  /** Must not be RUNNING at all (credential stores). */
  denyRunning: string[];
  /** Must not be running-and-visible (communications). */
  denyVisible: string[];
  /** Browser tab hosts that block the run (suffix match). */
  denyDomains: string[];
  stepCap: number;
  wallClockSeconds: number;
  pollMs: number;
  /** Shortcut names that turn Focus on/off around the run; empty disables. */
  focusOnShortcut: string;
  focusOffShortcut: string;
  /** Set by loadConfig when the config file does not exist: the path that was looked for. Never set by parseConfig. */
  missing?: string;
  source?: string;
}

export const DEFAULT_CONFIG: Config = {
  allowFullFrames: false,
  denyRunning: [],
  denyVisible: [],
  denyDomains: [],
  stepCap: 60,
  wallClockSeconds: 600,
  pollMs: 1000,
  focusOnShortcut: "",
  focusOffShortcut: "",
};

/** `key: value` lines; lists are comma-separated. Unknown keys ignored. */
export function parseConfig(raw: string): Config {
  const kv: Record<string, string> = {};
  for (const line of raw.split("\n")) {
    const m = line.match(/^\s*([a-z_]+):\s*(.*?)\s*$/i);
    if (m) kv[m[1].toLowerCase()] = m[2];
  }
  const list = (k: string) => (kv[k] ? kv[k].split(",").map((s) => s.trim()).filter(Boolean) : []);
  const num = (k: string, d: number) => (kv[k] && Number.isFinite(Number(kv[k])) ? Number(kv[k]) : d);
  return {
    allowFullFrames: kv.allow_full_frames === "true",
    denyRunning: list("deny_running"),
    denyVisible: list("deny_visible"),
    denyDomains: list("deny_domains").map((d) => d.toLowerCase()),
    stepCap: num("step_cap", DEFAULT_CONFIG.stepCap),
    wallClockSeconds: num("wall_clock_seconds", DEFAULT_CONFIG.wallClockSeconds),
    pollMs: num("poll_ms", DEFAULT_CONFIG.pollMs),
    focusOnShortcut: kv["focus_on_shortcut"] ?? "",
    focusOffShortcut: kv["focus_off_shortcut"] ?? "",
  };
}

/** A missing file is marked `missing` rather than quietly defaulted: supervise refuses it, because empty deny lists would let the vision leg see anything. */
export function loadConfig(path = DEFAULT_CONFIG_PATH): Config {
  const source = resolve(path);
  if (!existsSync(source)) return { ...DEFAULT_CONFIG, missing: source };
  return { ...parseConfig(readFileSync(source, "utf8")), source };
}

// ── Machine-facing providers (injected) ──────────────────────────────────────

export interface AppInfo {
  name: string;
  pid: number;
  isActive: boolean;
  isHidden: boolean;
  bundleId?: string;
}
export interface TabInfo {
  url: string;
}
export interface Providers {
  /** Running apps with hidden/active state (interceptor macos inspect). */
  apps: () => Promise<AppInfo[]>;
  /** Visible browser tabs (interceptor tabs --json). */
  tabs: () => Promise<TabInfo[]>;
  /** Interceptor daemon + bridge health (interceptor status --json). */
  interceptorHealthy: () => Promise<boolean>;
  /** Voice line. */
  notify: (message: string) => Promise<void>;
  /** Spawn the vision child: `bun ClaudeLeg.ts`. */
  spawn: (argv: string[], cwd: string) => ChildProcess;
  /** Run a shell verifier; resolves to its exit code. */
  runVerifier: (cmd: string) => Promise<number>;
  /** Run a Shortcut by name (Focus on/off); resolves to exit code. */
  runShortcut: (name: string) => Promise<number>;
  now: () => number;
}

// ── Deny scan ────────────────────────────────────────────────────────────────

export interface Denial {
  kind: "running" | "target" | "tab";
  name: string;
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function hostDenied(host: string, denyDomains: string[]): boolean {
  return denyDomains.some((d) => host === d || host.endsWith("." + d));
}

/**
 * Pure: given the current machine snapshot and the run's target apps, which deny rules fire.
 * Communications apps (deny_visible) block only when the run targets one: the leg captures
 * the target app's own window and nothing else (`macos screenshot --app`), so a chat app
 * open beside the target never reaches a frame. A targeted one is refused even hidden, since
 * a window capture sees it either way.
 */
export function scanDenials(cfg: Config, apps: AppInfo[], tabs: TabInfo[], targets: string[]): Denial[] {
  invariant(targets.length > 0, "scanDenials needs the run's target apps");
  const out: Denial[] = [];
  const lc = (s: string) => s.toLowerCase();
  const byName = (n: string) => apps.filter((a) => lc(a.name) === lc(n));
  const targeted = (n: string) => targets.some((t) =>
    lc(t) === lc(n) || byName(n).some((a) => a.bundleId !== undefined && lc(a.bundleId) === lc(t)));
  for (const n of cfg.denyRunning) if (byName(n).length) out.push({ kind: "running", name: n });
  for (const n of cfg.denyVisible) if (targeted(n)) out.push({ kind: "target", name: n });
  for (const t of tabs) {
    const h = hostOf(t.url);
    if (h && hostDenied(h, cfg.denyDomains)) out.push({ kind: "tab", name: h });
  }
  return out;
}

export function formatDenials(d: Denial[]): string {
  return d.map((x) => `${x.kind}: ${x.name}`).join("; ");
}

/** Hard cap on any verifier command; a verifier that hangs is a failed verifier. */
export const VERIFIER_TIMEOUT_MS = 120_000;

// ── Spawn argv ───────────────────────────────────────────────────────────────

/** The Claude leg's argument array for `bun`. The target is the allowlist's first app. */
export function buildClaudeArgv(s: { app: string; taskFile: string; outputFile: string; model: string; maxSteps: number; configPath?: string; denyTargets?: string[] }): string[] {
  invariant(s.app.length > 0 && s.app !== "(none)", "the claude leg needs a target app");
  invariant(s.maxSteps > 0, "max steps must be positive");
  return ["run", CLAUDE_LEG_PATH, "--app", s.app, "--task-file", s.taskFile, "--out", s.outputFile, "--model", s.model, "--max-steps", String(s.maxSteps),
    ...(s.configPath ? ["--config", s.configPath] : []), ...(s.denyTargets ? ["--deny-targets", JSON.stringify(s.denyTargets)] : [])];
}

/** Model for the Claude leg: an alias, never a pinned id (models.ts owns ids). */
export const CLAUDE_LEG_DEFAULT_MODEL = "opus";

// ── Event stream ─────────────────────────────────────────────────────────────

/** The Claude leg prints one {"type":"cu_action"} JSONL line per executed action; each is one step. */
export function isComputerUseEvent(line: string): boolean {
  return /"type"\s*:\s*"cu_action"/.test(line);
}

// ── Run record ───────────────────────────────────────────────────────────────

export type Verdict = "unverified" | "pass" | "fail";
export type RunState = "completed" | "aborted" | "refused";

export interface RunRecord {
  id: string;
  startedAt: string;
  finishedAt?: string;
  route: "claude";
  reason: "no-handle" | "escalated-after-2-failures";
  task: string;
  allowlist: string[];
  verifier: { kind: "cli" | "interceptor"; command: string };
  state: RunState;
  abortReason?: string;
  steps: number;
  durationMs: number;
  childExitCode: number | null;
  /** The leg's own final message. Never the verdict. */
  legReport: string;
  verdict: Verdict;
  verifierExitCode?: number;
  argv: string[];
}

/** The only writer of `verdict`. Anything else setting it is an invariant violation. */
export function setVerdict(rec: RunRecord, verifierExitCode: number): RunRecord {
  invariant(rec.verdict === "unverified", "verdict already set; the verifier runs exactly once");
  return { ...rec, verifierExitCode, verdict: verifierExitCode === 0 ? "pass" : "fail" };
}

export function newRecord(init: {
  task: string;
  allowlist: string[];
  verifier: RunRecord["verifier"];
  reason?: RunRecord["reason"];
  argv: string[];
  now: number;
}): RunRecord {
  invariant(init.verifier.command.trim().length > 0, "a run needs a declared verifier");
  invariant(init.allowlist.length > 0, "a run needs at least one allowlisted app");
  return {
    id: new Date(init.now).toISOString().replace(/[:.]/g, "-"),
    startedAt: new Date(init.now).toISOString(),
    route: "claude",
    reason: init.reason ?? "no-handle",
    task: init.task,
    allowlist: init.allowlist,
    verifier: init.verifier,
    state: "completed",
    steps: 0,
    durationMs: 0,
    childExitCode: null,
    legReport: "",
    verdict: "unverified",
    argv: init.argv,
  };
}

export function writeRecord(rec: RunRecord, dir = RUNS_DIR): string {
  invariant(rec.verdict !== "unverified" || rec.state === "refused", "a finished run is written only after its verifier ran");
  mkdirSync(dir, { recursive: true });
  const p = join(dir, `${rec.id}.json`);
  writeFileSync(p, JSON.stringify(rec, null, 2) + "\n");
  return p;
}

// ── Supervisor ───────────────────────────────────────────────────────────────

export interface RunRequest {
  task: string;
  /** Apps the leg may have frontmost. Default: the target app alone. */
  allowlist: string[];
  verifier: RunRecord["verifier"];
  reason?: RunRecord["reason"];
  stepCap?: number;
  wallClockSeconds?: number;
  pollMs?: number;
  scratchDir?: string;
  outputFile?: string;
  /** Test hook: skip the real machine and pretend the deny scan passed. */
  dryRun?: boolean;
  /** When set, every stdout line from the child is appended here (the JSONL event stream). */
  eventLog?: string;
  /** Claude leg model alias. Default CLAUDE_LEG_DEFAULT_MODEL. */
  claudeModel?: string;
}

export interface SuperviseResult {
  exitCode: number;
  record?: RunRecord;
  denials?: Denial[];
  message: string;
}

export async function supervise(req: RunRequest, cfg: Config, p: Providers): Promise<SuperviseResult> {
  // 1. Channel.
  if (getNotificationChannel() === "headless") {
    return { exitCode: EXIT.HEADLESS, message: "refused: headless channel; ComputerUse runs only from a terminal session" };
  }
  // 2. Verifier declared.
  if (!req.verifier || !req.verifier.command.trim()) {
    return { exitCode: EXIT.NO_VERIFIER, message: "refused: no verifier declared; the actor never grades itself" };
  }
  // 3. Interceptor preflight.
  if (!(await p.interceptorHealthy())) {
    return { exitCode: EXIT.PREFLIGHT, message: "refused: Interceptor preflight failed; a broken evidence path is not a reason to fall back to the vision leg" };
  }
  // 3b. No config file means no deny lists were ever chosen; fail closed rather than run with empty ones.
  if (cfg.missing) {
    return { exitCode: EXIT.DENIED, message: `refused: no ComputerUse Config.md at ${cfg.missing}; copy skills/ComputerUse/Config.example.md there and set the deny lists (Setup.md)` };
  }
  // 4. Deny scan.
  let apps: AppInfo[], tabs: TabInfo[];
  try {
    [apps, tabs] = await Promise.all([p.apps(), p.tabs()]);
  } catch (e) {
    return { exitCode: EXIT.PREFLIGHT, message: `refused: deny scan could not read the machine (${(e as Error).message}); an unread machine is never a clean one` };
  }
  const denials = scanDenials(cfg, apps, tabs, req.allowlist);
  if (denials.length) {
    return { exitCode: EXIT.DENIED, denials, message: `refused: deny list — ${formatDenials(denials)}` };
  }
  if (cfg.allowFullFrames !== true) return { exitCode: EXIT.OK, message: FRAME_CONSENT_NEEDED };

  const scratch = req.scratchDir ?? join(HOME, "Downloads", "computeruse-scratch");
  mkdirSync(scratch, { recursive: true });
  const out = req.outputFile ?? join(scratch, "last-message.txt");
  const stepCap = req.stepCap ?? cfg.stepCap;
  const taskFile = join(scratch, "task.txt");
  writeFileSync(taskFile, req.task);
  const argv = buildClaudeArgv({ app: req.allowlist[0], taskFile, outputFile: out, model: req.claudeModel ?? CLAUDE_LEG_DEFAULT_MODEL, maxSteps: stepCap, configPath: cfg.source, denyTargets: req.allowlist });
  const start = p.now();
  let rec = newRecord({ task: req.task, allowlist: req.allowlist, verifier: req.verifier, reason: req.reason, argv, now: start });

  if (req.dryRun) {
    return { exitCode: EXIT.OK, record: rec, message: `dry-run: would spawn bun ${argv.join(" ")}` };
  }

  const wall = (req.wallClockSeconds ?? cfg.wallClockSeconds) * 1000;
  const pollMs = req.pollMs ?? cfg.pollMs;
  invariant(stepCap > 0 && wall > 0 && pollMs > 0, "caps must be positive");

  let child: ChildProcess | undefined;
  let abortReason: string | undefined;
  let killed = false;
  const kill = (why: string) => {
    if (killed) return;
    killed = true;
    abortReason = why;
    if (!child) return;
    if (child.pid) killTree(child.pid);
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
  };

  let buf = "";
  let exitCode: number | null = null;
  let wallTimer: ReturnType<typeof setTimeout> | undefined;
  let watcher: ReturnType<typeof setInterval> | undefined;
  const onLine = (line: string) => {
    if (req.eventLog) { try { appendFileSync(req.eventLog, line + "\n"); } catch { /* best-effort log */ } }
    if (isComputerUseEvent(line)) {
      rec.steps++;
      if (rec.steps >= stepCap) kill(`step cap ${stepCap} reached`);
    }
  };
  // A supervisor exception (a spawn that throws, an unwritable event log) is an abort: it still falls through to the verifier, the record and Focus off.
  try {
    if (cfg.focusOnShortcut) await p.runShortcut(cfg.focusOnShortcut);
    await p.notify(`Claude is taking the screen for: ${req.task.slice(0, 80)}. Hands off.`);

    const spawned = p.spawn(argv, scratch);
    child = spawned;
    if (req.eventLog) writeFileSync(req.eventLog, "");
    spawned.stdout?.on("data", (d: Buffer) => {
      buf += d.toString();
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
    });

    wallTimer = setTimeout(() => kill(`wall clock ${wall / 1000}s reached`), wall);
    // The allowlist check arms the first time an allowlisted app is frontmost:
    // at spawn the front app is whatever the principal was using.
    let armed = false;
    const inAllow = (app: AppInfo) => req.allowlist.some((n) =>
      n.toLowerCase() === app.name.toLowerCase()
      || (app.bundleId !== undefined && n.toLowerCase() === app.bundleId.toLowerCase()));
    watcher = setInterval(async () => {
      try {
        const [a, t] = await Promise.all([p.apps(), p.tabs()]);
        const d = scanDenials(cfg, a, t, req.allowlist);
        if (d.length) return kill(`deny list mid-run — ${formatDenials(d)}`);
        const front = a.find((x) => x.isActive);
        if (front && inAllow(front)) armed = true;
        // The leg drives apps through the bridge without foregrounding them, so the target
        // may never become frontmost. Not arming is fine; the frontmost rule only binds
        // once the target has been front.
        if (!armed) return;
        if (front && !inAllow(front)) return kill(`frontmost app left the allowlist: ${front.name}`);
      } catch (e) {
        kill(`watcher error: ${(e as Error).message}`);
      }
    }, pollMs);

    exitCode = await new Promise((res) => {
      spawned.on("exit", (code) => res(code));
      spawned.on("error", () => res(null));
    });
  } catch (e) {
    kill(`supervisor error: ${(e as Error).message}`);
  } finally {
    clearTimeout(wallTimer);
    clearInterval(watcher);
  }
  if (buf.length) onLine(buf);

  rec.childExitCode = exitCode;
  if (!killed && exitCode === EXIT.DENIED) { killed = true; abortReason = "frame denied at capture or handoff"; }
  rec.durationMs = p.now() - start;
  rec.state = killed ? "aborted" : "completed";
  rec.abortReason = abortReason;
  try { rec.legReport = existsSync(out) ? readFileSync(out, "utf8").slice(0, 4000) : ""; } catch { rec.legReport = ""; }

  // Every exit path runs the verifier. The verifier alone sets the verdict.
  // A verifier that throws is a failed verifier, and Focus goes off either way.
  let vcode: number;
  try { vcode = await p.runVerifier(req.verifier.command); } catch { vcode = 1; }
  rec = setVerdict(rec, vcode);
  rec.finishedAt = new Date(p.now()).toISOString();

  if (cfg.focusOffShortcut) { try { await p.runShortcut(cfg.focusOffShortcut); } catch { /* best-effort; the record still returns */ } }
  await p.notify(
    rec.state === "aborted"
      ? `Claude run aborted: ${abortReason}. Verifier ${rec.verdict}.`
      : `Claude finished. Verifier ${rec.verdict}.`,
  );

  const code = rec.state === "aborted" ? EXIT.ABORTED : rec.verdict === "pass" ? EXIT.OK : EXIT.FAIL;
  return { exitCode: code, record: rec, message: `${rec.state}; steps=${rec.steps}; verdict=${rec.verdict}${abortReason ? `; abort=${abortReason}` : ""}` };
}

export const FRAME_CONSENT_NEEDED = "needs consent: set allow_full_frames: true in ComputerUse/Config.md";

export async function requireFrameAllowed(cfg: Config, p: Pick<Providers, "apps" | "tabs">, targets: string[]): Promise<void> {
  const [apps, tabs] = await Promise.all([p.apps(), p.tabs()]);
  const denials = scanDenials(cfg, apps, tabs, targets);
  if (denials.length) throw new Error(`deny list — ${formatDenials(denials)}`);
}

// ── Process tree ─────────────────────────────────────────────────────────────

function childPids(pid: number): number[] {
  const r = Bun.spawnSync(["pgrep", "-P", String(pid)], { stdout: "pipe", stderr: "ignore" });
  return r.stdout.toString().split("\n").map(Number).filter((n) => Number.isInteger(n) && n > 0);
}

/**
 * Kills `pid` and every descendant. Killing only the actor left the Claude leg's
 * `claude` and in-flight `interceptor` children running past an abort. Each process is
 * stopped before its children are listed, so nothing in the tree can fork a new one
 * between the walk and the kill.
 */
export function killTree(pid: number): void {
  const seen = new Set<number>();
  const freeze = (p: number) => {
    if (seen.has(p)) return;
    seen.add(p);
    try { process.kill(p, "SIGSTOP"); } catch { /* already gone */ }
    for (const c of childPids(p)) freeze(c);
  };
  freeze(pid);
  for (const p of seen) { try { process.kill(p, "SIGKILL"); } catch { /* already gone */ } }
}

// ── Real providers ───────────────────────────────────────────────────────────

async function sh(cmd: string, args: string[]): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn([cmd, ...args], { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(proc.stdout).text();
  const code = await proc.exited;
  return { code, out };
}

function jsonTail(s: string): unknown {
  const i = s.indexOf("{"); const j = s.lastIndexOf("}");
  const k = s.indexOf("["); const l = s.lastIndexOf("]");
  const start = i >= 0 && (k < 0 || i < k) ? i : k;
  const end = start === i ? j : l;
  if (start < 0 || end < 0) throw new Error("no JSON in output");
  return JSON.parse(s.slice(start, end + 1));
}

/**
 * Pure: the bridge is usable for the deny scan only when Accessibility is granted.
 * Rebuilding or re-signing the bridge can invalidate its TCC grants. Without Accessibility,
 * `macos inspect` can return no apps, leaving the deny scan without a reliable inventory.
 * Refuse the run with exit code 4 when the bridge lacks the grant.
 */
export function bridgeTrusted(trust: unknown): boolean {
  const t = trust as { permissions?: { name?: string; granted?: boolean }[] } | null;
  return !!t?.permissions?.some((p) => p?.name === "Accessibility" && p?.granted === true);
}

export const realProviders: Providers = {
  // A failed or malformed inspection throws rather than returning []: an empty list would
  // pass the deny scan, so supervise refuses and the watcher aborts instead.
  async apps() {
    const { code, out } = await sh("interceptor", ["macos", "inspect"]);
    const j = jsonTail(out) as { apps?: AppInfo[] };
    if (code !== 0 || !Array.isArray(j.apps)) throw new Error(`interceptor macos inspect gave no app list (exit ${code})`);
    return j.apps.map((a) => ({ name: a.name, pid: a.pid, isActive: !!a.isActive, isHidden: !!a.isHidden, bundleId: a.bundleId }));
  },
  async tabs() {
    const { code, out } = await sh("interceptor", ["tabs", "--json"]);
    const j = jsonTail(out) as { success?: boolean; data?: TabInfo[] };
    if (code !== 0 || j.success === false || !Array.isArray(j.data)) throw new Error(`interceptor tabs gave no tab list (exit ${code})`);
    return j.data.map((t) => ({ url: t.url }));
  },
  async interceptorHealthy() {
    try {
      const { out } = await sh("interceptor", ["status", "--json"]);
      const j = jsonTail(out) as { daemon?: boolean; bridge?: boolean };
      if (!j.daemon || !j.bridge) return false;
      const { out: trust } = await sh("interceptor", ["macos", "trust", "--json"]);
      return bridgeTrusted(jsonTail(trust));
    } catch {
      return false;
    }
  },
  async notify(message) {
    try {
      await fetch(`${PULSE_BASE}/notify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message }),
      });
    } catch { /* voice is best-effort */ }
  },
  spawn(argv, cwd) {
    return nodeSpawn("bun", argv, { cwd, stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, LIFEOS_NOTIFICATION_CHANNEL: "headless" } });
  },
  async runVerifier(cmd) {
    // Cap verifier runtime so a hung command cannot pin the runner. Count a timeout as a failure.
    // The cap kills the whole tree: killing only bash would leave a hung `shortcuts` child running.
    const proc = Bun.spawn(["bash", "-lc", cmd], { stdout: "inherit", stderr: "inherit" });
    const timer = setTimeout(() => { killTree(proc.pid); try { proc.kill("SIGKILL"); } catch { /* gone */ } }, VERIFIER_TIMEOUT_MS);
    const code = await proc.exited;
    clearTimeout(timer);
    return code;
  },
  async runShortcut(name) {
    const { code } = await sh("shortcuts", ["run", name]);
    return code;
  },
  now: () => Date.now(),
};

// ── CLI ──────────────────────────────────────────────────────────────────────

function usage(): never {
  console.error(`usage: bun Run.ts --task "<what the Claude leg should do>" --app <TargetApp> [--app <Other>] --verify "<shell cmd>" [--verify-kind cli|interceptor]
       [--model <alias>] [--config <path>] [--step-cap N] [--wall-clock SECONDS] [--poll-ms N] [--scratch DIR] [--dry-run]
exit codes: 0 pass · 1 verifier failed · 2 deny list · 3 headless · 4 interceptor preflight · 5 no verifier · 6 aborted`);
  process.exit(64);
}

/** Every option the runner takes. Anything else is refused before a run can start, so a retired or mistyped flag never falls through to a live run. */
const KNOWN_OPTIONS = new Set(["task", "app", "verify", "verify-kind", "model", "config", "step-cap", "wall-clock", "poll-ms", "scratch", "dry-run"]);
export function unknownOptions(parsed: Record<string, unknown>): string[] {
  return Object.keys(parsed).filter((k) => !KNOWN_OPTIONS.has(k));
}

/** Parses `--key value` pairs. Anything that is not one (a single-dash flag, a bare word, `--app` with no name after it) lands in `stray`, so nothing is skipped in silence. */
function parseArgs(argv: string[]) {
  // No prototype, so a key such as __proto__ is an own key like any other and is seen by unknownOptions.
  const a: Record<string, string | boolean | string[]> = Object.create(null);
  const stray: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (!t.startsWith("--")) { stray.push(t); continue; }
    const k = t.slice(2);
    const v = argv[i + 1];
    if (k === "app") {
      if (v === undefined || v.startsWith("--")) { stray.push("--app (no app named)"); continue; }
      (a.app as string[] | undefined) ? (a.app as string[]).push(v) : (a.app = [v]); i++; continue;
    }
    if (v === undefined || v.startsWith("--")) { a[k] = true; continue; }
    a[k] = v; i++;
  }
  return { a, stray };
}

if (import.meta.main) {
  const { a, stray } = parseArgs(process.argv.slice(2));
  const unknown = [...unknownOptions(a).map((k) => `--${k}`), ...stray];
  if (unknown.length) { console.error(`unknown option: ${unknown.join(", ")}`); usage(); }
  const cfg = loadConfig(typeof a.config === "string" ? resolve(a.config as string) : DEFAULT_CONFIG_PATH);
  const task = typeof a.task === "string" ? a.task : "";
  const apps = (a.app as string[] | undefined) ?? [];
  const verify = typeof a.verify === "string" ? a.verify : "";
  if (!task && !a["dry-run"]) usage();
  const req: RunRequest = {
    task: task || "(dry run)",
    allowlist: apps.length ? apps : ["(none)"],
    verifier: { kind: (a["verify-kind"] as "cli" | "interceptor") ?? "cli", command: verify || (a["dry-run"] ? "true" : "") },
    stepCap: typeof a["step-cap"] === "string" ? Number(a["step-cap"]) : undefined,
    wallClockSeconds: typeof a["wall-clock"] === "string" ? Number(a["wall-clock"]) : undefined,
    pollMs: typeof a["poll-ms"] === "string" ? Number(a["poll-ms"]) : undefined,
    scratchDir: typeof a.scratch === "string" ? resolve(a.scratch as string) : undefined,
    dryRun: !!a["dry-run"],
    claudeModel: typeof a.model === "string" ? a.model : undefined,
  };
  const r = await supervise(req, cfg, realProviders);
  if (r.record && !req.dryRun) {
    const path = writeRecord(r.record);
    console.error(`record: ${path}`);
  }
  console.log(r.message);
  process.exit(r.exitCode);
}
