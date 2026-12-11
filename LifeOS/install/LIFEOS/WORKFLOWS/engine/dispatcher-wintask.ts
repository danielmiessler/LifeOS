#!/usr/bin/env bun
/**
 * The Workflows dispatcher as a Windows Task Scheduler task (no launchd or systemd there). ISA ISC-343.
 *
 * Only the one dispatcher is ever registered: a workflow never gets a task of its own (ISC-311), so no time trigger can
 * fire twice. The task lives under the current user's `\LifeOS\` folder (no admin rights), starts at logon and on
 * install, and runs `conhost.exe --headless bun dispatcher-wintask.ts host …` so no console window flashes.
 *
 * Task Scheduler can start a program and nothing more: it cannot set a task's environment, redirect its output or keep
 * it alive after a clean exit. The `host` command of this file supplies those three for the dispatcher, the way the
 * plist does on macOS: it sets HOME, PATH and the baked variables, appends the dispatcher's output to its logs, and
 * starts `dispatcher.ts serve` again 30 s after any exit (launchd KeepAlive + ThrottleInterval; `serve` exits 0 when
 * its engine source changes). Stopping the dispatcher never stops the runs it started: Windows does not end a
 * process's children with it (launchd AbandonProcessGroup).
 *
 * One clock, even across a reinstall: the host writes its pid to a file beside its logs and watches it. A newer host
 * (a reinstall) or an uninstall replaces or removes that file, and the older host then stops its dispatcher and exits,
 * whether or not Task Scheduler's /End reached it.
 *
 * Every effect is injectable (the schtasks/PowerShell runner, the temp directory) so tests never reach Task Scheduler.
 * Called only through schedule-install.ts's platform switch. Mechanics taken from the Task Scheduler backend in
 * public PR #2578, @JuckZ, which ran this dispatcher on Windows 11 for several days.
 */
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { invariant } from "../../TOOLS/Invariant.ts";
import { HEADLESS_CHANNEL } from "./schedule.ts";

export const TASK_FOLDER = "\\LifeOS\\";
const THIS_FILE = import.meta.path;
const LABEL_RE = /^[A-Za-z0-9._-]+$/;
/** launchd's ThrottleInterval for the dispatcher plist. */
export const RESTART_SEC = 30;

export type WinRun = (argv: string[]) => { code: number; stdout: string; stderr: string };

export function realWinRun(argv: string[]): { code: number; stdout: string; stderr: string } {
  try {
    const p = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe" });
    return { code: p.exitCode ?? 1, stdout: p.stdout.toString(), stderr: p.stderr.toString().slice(0, 300) };
  } catch (error) {
    return { code: 127, stdout: "", stderr: String(error).slice(0, 300) };
  }
}

export function taskName(label: string): string {
  invariant(LABEL_RE.test(label), `Invalid task label ${JSON.stringify(label)}`);
  return `${TASK_FOLDER}${label}`;
}

/** One argument quoted by the CommandLineToArgvW rules the host's command line is parsed with. */
export function quoteArg(a: string): string {
  if (a && !/[\s"]/.test(a)) return a;
  return `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

/** XML text, refusing control characters, so no value can break out of its element. */
export function xmlText(v: string): string {
  invariant(!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(v), "Refusing to render a task field containing a control character");
  return v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export interface WinTaskOptions {
  label: string;
  /** The dispatcher.ts the host runs. */
  dispatcher: string;
  home?: string;
  /** The bun that runs the host and the dispatcher; the PATH bun by default. */
  bun?: string;
  /** The install-root variables (installRootEnv), baked in as the plist bakes them. */
  extraEnv?: Record<string, string>;
  /** Where the host writes its logs and pid file; %LOCALAPPDATA%\lifeos\logs by default. */
  logsDir?: string;
  /** DOMAIN\user the task runs as; the installing user by default. */
  user?: string;
  /** %SystemRoot%; C:\Windows by default. */
  systemRoot?: string;
  run?: WinRun;
  /** Where the task XML is staged for schtasks /XML. */
  tmp?: string;
  /** false renders nothing to Task Scheduler. */
  load?: boolean;
}

function resolved(opts: WinTaskOptions) {
  const home = opts.home ?? process.env.USERPROFILE ?? homedir();
  const logs = opts.logsDir ?? join(process.env.LOCALAPPDATA || join(home, "AppData", "Local"), "lifeos", "logs");
  const bun = opts.bun ?? Bun.which("bun") ?? process.execPath;
  const user = opts.user ?? (process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${process.env.USERNAME ?? ""}` : process.env.USERNAME ?? "");
  const conhost = join(opts.systemRoot ?? process.env.SystemRoot ?? "C:\\Windows", "System32", "conhost.exe");
  return { home, logs, bun, user, conhost };
}

export const pidFile = (logs: string, label: string) => join(logs, `${label}.host.pid`);

/** The task's Arguments: everything after conhost.exe. */
export function taskArguments(opts: WinTaskOptions): string {
  const { home, logs, bun } = resolved(opts);
  const env = { ...(opts.extraEnv ?? {}), HOME: home, LIFEOS_NOTIFICATION_CHANNEL: HEADLESS_CHANNEL };
  const argv = ["--headless", bun, THIS_FILE, "host", "--label", opts.label, "--dispatcher", opts.dispatcher, "--logs", logs];
  for (const [k, v] of Object.entries(env)) argv.push("--env", `${k}=${v}`);
  return argv.map(quoteArg).join(" ");
}

export function renderTaskXml(opts: WinTaskOptions): string {
  const { user, conhost, home } = resolved(opts);
  return [
    `<?xml version="1.0" encoding="UTF-16"?>`,
    `<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">`,
    `<RegistrationInfo><Description>LifeOS Workflows dispatcher (generated by WORKFLOWS/engine/dispatcher-wintask.ts; re-run the installer, do not edit)</Description>` +
      `<URI>${xmlText(taskName(opts.label))}</URI></RegistrationInfo>`,
    `<Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${xmlText(user)}</UserId><Delay>PT30S</Delay></LogonTrigger></Triggers>`,
    `<Principals><Principal id="Author"><UserId>${xmlText(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>`,
    `<Settings>`,
    // One host at a time: a second start while one runs is ignored.
    `<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>`,
    `<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>`,
    `<AllowHardTerminate>true</AllowHardTerminate><StartWhenAvailable>true</StartWhenAvailable>`,
    `<RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>`,
    `<IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>`,
    `<AllowStartOnDemand>true</AllowStartOnDemand><Enabled>true</Enabled><Hidden>false</Hidden>`,
    `<RunOnlyIfIdle>false</RunOnlyIfIdle><WakeToRun>false</WakeToRun>`,
    // Long-running: no time limit, and Task Scheduler restarts a host that itself fails.
    `<ExecutionTimeLimit>PT0S</ExecutionTimeLimit><Priority>7</Priority>`,
    `<RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>`,
    `</Settings>`,
    `<Actions Context="Author"><Exec><Command>${xmlText(conhost)}</Command><Arguments>${xmlText(taskArguments(opts))}</Arguments>` +
      `<WorkingDirectory>${xmlText(home)}</WorkingDirectory></Exec></Actions>`,
    `</Task>`,
  ].join("\r\n");
}

const schtasks = (run: WinRun, args: string[]) => run(["schtasks.exe", ...args]);

/** The registered task's state and arguments, read through PowerShell because schtasks /Query prints localized words. */
export function queryTask(opts: WinTaskOptions): { state: string; args: string } | null {
  const run = opts.run ?? realWinRun;
  const name = taskName(opts.label).slice(TASK_FOLDER.length);
  const script =
    "$ErrorActionPreference='SilentlyContinue';" +
    `$t = Get-ScheduledTask -TaskPath '${TASK_FOLDER}' -TaskName '${name}';` +
    "if ($t) { [pscustomobject]@{ state=[string]$t.State; args=[string]$t.Actions[0].Arguments } | ConvertTo-Json -Compress }";
  const r = run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script]);
  const text = r.stdout.trim();
  if (r.code !== 0 || !text) return null;
  try {
    const parsed = JSON.parse(text) as { state?: unknown; args?: unknown };
    return { state: String(parsed.state ?? ""), args: String(parsed.args ?? "") };
  } catch {
    return null;
  }
}

export interface WinTaskResult { taskPath: string; loaded: boolean }

export function installWinTask(opts: WinTaskOptions): WinTaskResult {
  const name = taskName(opts.label);
  const xml = renderTaskXml(opts);
  if (opts.load === false) return { taskPath: name, loaded: false };
  const run = opts.run ?? realWinRun;
  mkdirSync(resolved(opts).logs, { recursive: true });
  schtasks(run, ["/End", "/TN", name]);
  const stage = mkdtempSync(join(opts.tmp ?? tmpdir(), "lifeos-task-"));
  try {
    const xmlPath = join(stage, `${opts.label}.xml`);
    // UTF-16LE with a byte-order mark: the encoding schtasks /XML reliably accepts.
    writeFileSync(xmlPath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, "utf16le")]));
    const created = schtasks(run, ["/Create", "/TN", name, "/XML", xmlPath, "/F"]);
    invariant(created.code === 0, `schtasks /Create ${name} failed (${created.code}): ${(created.stderr || created.stdout).trim()}`);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return { taskPath: name, loaded: schtasks(run, ["/Run", "/TN", name]).code === 0 };
}

/** Leaves a current, running task alone; reinstalls a missing, stale or stopped one. */
export function ensureWinTask(opts: WinTaskOptions): WinTaskResult {
  if (opts.load === false) return { taskPath: taskName(opts.label), loaded: false };
  const t = queryTask(opts);
  if (t && t.state === "Running" && t.args === taskArguments(opts)) return { taskPath: taskName(opts.label), loaded: true };
  return installWinTask(opts);
}

export function uninstallWinTask(opts: WinTaskOptions): { taskPath: string; removed: boolean } {
  const name = taskName(opts.label);
  // Removing the pid file stands a running host down even if /End does not reach it.
  rmSync(pidFile(resolved(opts).logs, opts.label), { force: true });
  if (opts.load === false) return { taskPath: name, removed: false };
  const run = opts.run ?? realWinRun;
  if (schtasks(run, ["/Query", "/TN", name]).code !== 0) return { taskPath: name, removed: false };
  schtasks(run, ["/End", "/TN", name]);
  const del = schtasks(run, ["/Delete", "/TN", name, "/F"]);
  return { taskPath: name, removed: del.code === 0 };
}

/* ── host: what the task runs ───────────────────────────────────────────── */

/** True when another host (a reinstall) or an uninstall has taken this host's place, so it must stop. */
export function replaced(file: string, pid: number): boolean {
  try {
    return readFileSync(file, "utf8").trim() !== String(pid);
  } catch {
    return true;
  }
}

/** The dispatcher's environment: the task's own, HOME from USERPROFILE, bun's directory first on PATH, then the baked values. */
export function hostEnv(base: Record<string, string | undefined>, bun: string, baked: Record<string, string>, gitUsrBin = "C:\\Program Files\\Git\\usr\\bin"): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (typeof v === "string") env[k] = v;
  if (!env.HOME) env.HOME = env.USERPROFILE ?? homedir();
  // Git's POSIX tools go last so they never shadow System32 for children that expect the Windows ones.
  const inherited = env.PATH ?? env.Path ?? "";
  delete env.Path;
  env.PATH = [win32.dirname(bun), inherited, existsSync(gitUsrBin) ? gitUsrBin : ""].filter(Boolean).join(";");
  return { ...env, ...baked };
}

export function parseHostArgs(argv: string[]): { label: string; dispatcher: string; logs: string; env: Record<string, string> } {
  const out = { label: "", dispatcher: "", logs: "", env: {} as Record<string, string> };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i + 1] ?? "";
    if (argv[i] === "--label") { out.label = v; i++; }
    else if (argv[i] === "--dispatcher") { out.dispatcher = v; i++; }
    else if (argv[i] === "--logs") { out.logs = v; i++; }
    else if (argv[i] === "--env") {
      const at = v.indexOf("=");
      invariant(at > 0, `--env needs KEY=VALUE, got ${JSON.stringify(v)}`);
      out.env[v.slice(0, at)] = v.slice(at + 1);
      i++;
    }
  }
  invariant(LABEL_RE.test(out.label) && out.dispatcher && out.logs, "host needs --label, --dispatcher and --logs");
  return out;
}

async function host(argv: string[]): Promise<number> {
  const a = parseHostArgs(argv);
  mkdirSync(a.logs, { recursive: true });
  const pid = pidFile(a.logs, a.label);
  writeFileSync(pid, `${process.pid}\n`);
  const env = hostEnv(process.env, process.execPath, a.env);
  const say = (line: string) => { try { writeFileSync(join(a.logs, `${a.label}.err.log`), `[${new Date().toISOString()}] host: ${line}\n`, { flag: "a" }); } catch { /* the log is all there is */ } };
  for (;;) {
    if (replaced(pid, process.pid)) { say("replaced by a newer host or an uninstall; standing down"); return 0; }
    const out = openSync(join(a.logs, `${a.label}.out.log`), "a");
    const err = openSync(join(a.logs, `${a.label}.err.log`), "a");
    const child = Bun.spawn([process.execPath, a.dispatcher, "serve"], { cwd: dirname(a.dispatcher), env, stdout: out, stderr: err, stdin: "ignore" });
    closeSync(out);
    closeSync(err);
    let done = false;
    void child.exited.then(() => { done = true; });
    while (!done) {
      await Bun.sleep(5_000);
      if (!done && replaced(pid, process.pid)) {
        say("replaced while the dispatcher ran; stopping it (its runs keep going)");
        child.kill();
        await child.exited;
        return 0;
      }
    }
    say(`dispatcher exited ${child.exitCode}; starting it again in ${RESTART_SEC} s`);
    await Bun.sleep(RESTART_SEC * 1000);
  }
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  if (command !== "host") {
    console.error("usage: dispatcher-wintask.ts host --label <label> --dispatcher <dispatcher.ts> --logs <dir> [--env KEY=VALUE]...");
    process.exit(2);
  }
  host(rest).then(code => process.exit(code), error => { console.error(String(error)); process.exit(1); });
}
