#!/usr/bin/env bun
/**
 * InstallSupervise.ts: runs a repo's Fleet supervisor as a login service (launchd on macOS, systemd --user on Linux).
 *
 *   bun InstallSupervise.ts --repo owner/name              # install, or replace the installed one
 *   bun InstallSupervise.ts --repo owner/name --status
 *   bun InstallSupervise.ts --repo owner/name --uninstall  # stops after the running pass
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { FLEET_SUPERVISE_PREFIX, installedSupervisors } from "../TOOLS/lib/FleetSupervisors";
import { installVerb } from "../TOOLS/lib/InstallVerb";
import { tryKernelLock } from "../TOOLS/lib/KernelLockHandle";
import { agentPath, writeAgent } from "../TOOLS/lib/LaunchAgent";
import { escapeXml } from "../TOOLS/lib/PlistRootEnv";
import * as systemd from "../TOOLS/lib/SystemdUser";
import { claudeDirFor, durableClaudeDirFor, isSlotHome, lifeosDirFor, slotsRootFor } from "../TOOLS/Paths";
import { cmd } from "../TOOLS/Services";
import { defaultPath, HEADLESS_CHANNEL, resolveOnPath } from "../WORKFLOWS/engine/schedule";
import { registerService, unregisterService } from "../WORKFLOWS/engine/schedule-install";
import { ledgerFile } from "./lib/ledger";
import { loadOrchestrate } from "./lib/orchestrate-config";
import { reposFile } from "./lib/repo";
import { principalFile, principalLogin } from "./lib/ruling";
import { supervisorPaths, supervisorSlug, type SupervisorPaths } from "./lib/supervise";

const REPO = /^[A-Za-z0-9][A-Za-z0-9-]*\/[\w.][\w.-]*$/;
const TEMPLATE = join(import.meta.dir, "com.lifeos.fleet-supervise.plist.template");
/** A stop waits for the running pass, and one hosted walk inside a pass can take 25 minutes. */
const STOP_SEC = 3600;
const REQUIRED = ["bun", "gh", "claude"];
const OPTIONAL = ["git", "ssh", "rg", "node", "codex"];

export type SupervisorService = {
  repo: string; label: string; command: string[]; workDir: string; log: string;
  paths: SupervisorPaths; environment: Record<string, string>;
  /** Required programs the given PATH does not hold. */
  missing: string[];
};

/** The LifeOS folder a service may name: an account slot's folder comes and goes, so a slot resolves to its install. */
function installRoot(env: NodeJS.ProcessEnv, home: string): string {
  return lifeosDirFor(isSlotHome(claudeDirFor(env, home), slotsRootFor(env, home))
    ? { CLAUDE_CONFIG_DIR: durableClaudeDirFor(env, home) } : env, home);
}

export function supervisorService(repo: string, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): SupervisorService {
  const lifeos = installRoot(env, home);
  const found = Object.fromEntries([...REQUIRED, ...OPTIONAL].map(tool => [tool, resolveOnPath(tool, env.PATH ?? "")]));
  const dirs = [...Object.values(found).flatMap(path => path ? [dirname(path)] : []), join(home, ".local", "bin"), ...defaultPath(home).split(delimiter)];
  const paths = supervisorPaths(repo, ledgerFile({ LIFEOS_DIR: lifeos }));
  return {
    repo, label: FLEET_SUPERVISE_PREFIX + supervisorSlug(repo),
    command: [found.bun ?? "bun", join(lifeos, "FLEET", "Fleet.ts"), "orchestrate", "supervise", "--repo", repo],
    workDir: lifeos, log: paths.log, paths,
    // LIFEOS_DIR last: Fleet reads it first at run time, and the installing shell's own value can name another folder.
    environment: { ...systemd.installRootEnv(env, home), LIFEOS_DIR: lifeos, HOME: home, PATH: [...new Set(dirs)].join(delimiter), LIFEOS_NOTIFICATION_CHANNEL: HEADLESS_CHANNEL },
    missing: REQUIRED.filter(tool => !found[tool]),
  };
}

export function renderPlist(s: SupervisorService, template = readFileSync(TEMPLATE, "utf8")): string {
  const string = (value: string) => `<string>${escapeXml(value)}</string>`;
  const values: Record<string, string> = {
    LABEL: escapeXml(s.label), WORK_DIR: escapeXml(s.workDir), LOG: escapeXml(s.log), COMMAND: s.command.map(string).join(""), STOP_SEC: String(STOP_SEC),
    ENVIRONMENT: Object.entries(s.environment).map(([key, value]) => `<key>${escapeXml(key)}</key>${string(value)}`).join(""),
  };
  return template.replace(/\{\{(\w+)\}\}/g, (token, name: string) => {
    const value = values[name];
    if (value === undefined) throw new Error(`the plist template has an unknown placeholder ${token}`);
    return value;
  });
}

export function systemdSpec(s: SupervisorService): systemd.UnitSpec {
  return {
    label: s.label, description: `Fleet supervisor for ${s.repo}`, exec: s.command, logPath: s.log, workingDirectory: s.workDir, environment: s.environment,
    // Builds a pass started outlive the supervisor, and systemd's default kill mode would end them with it.
    schedule: { kind: "daemon", restartSec: 60 }, restart: "on-failure", killMode: "process", timeoutStopSec: STOP_SEC,
  };
}

export function registryRow(s: SupervisorService) {
  const install = ["bun", join(s.workDir, "FLEET", "InstallSupervise.ts"), "--repo", s.repo];
  return {
    label: s.label, title: `Fleet supervisor (${s.repo})`, category: "jobs", optIn: true,
    purpose: `Runs the Fleet loop for ${s.repo} pass after pass, and restarts after a crash but not after a clean stop.`,
    install: cmd(...install), uninstall: cmd(...install, "--uninstall"),
  };
}

const log = (line: string) => console.log(`[InstallSupervise] ${line}`);
const servicesFile = (s: SupervisorService) => join(s.workDir, "USER", "CONFIG", "services.json");
const domain = () => `gui/${process.getuid!()}`;

function launchctl(...args: string[]): { ok: boolean; out: string; err: string } {
  const r = Bun.spawnSync(["launchctl", ...args], { timeout: 30_000 });
  return { ok: r.exitCode === 0, out: r.stdout.toString(), err: r.stderr.toString().trim() };
}

const loaded = (s: SupervisorService) => process.platform === "linux"
  ? existsSync(join(systemd.UNIT_DIR, `${s.label}.service`)) : launchctl("print", `${domain()}/${s.label}`).ok;

function sayWaiting(s: SupervisorService): void {
  if (loaded(s)) log(`stopping ${s.label}: waiting for its running pass to finish, up to ${STOP_SEC / 60} minutes`);
}

/** launchctl bootout can return while the running pass is still finishing, and a bootstrap before it ends fails. */
async function unload(s: SupervisorService): Promise<void> {
  if (!loaded(s)) return;
  const out = launchctl("bootout", `${domain()}/${s.label}`);
  const limit = STOP_SEC + 60, deadline = Date.now() + limit * 1000;
  while (loaded(s)) {
    if (Date.now() > deadline) throw new Error(`${s.label} is still loaded after ${limit}s: ${out.err || "launchctl bootout gave no reason"}`);
    await Bun.sleep(1000);
  }
}

async function install(s: SupervisorService): Promise<number> {
  if (s.missing.length) { log(`not on PATH: ${s.missing.join(", ")}; the supervisor needs each of them`); return 1; }
  sayWaiting(s);
  if (!loaded(s)) {
    const lock = tryKernelLock(s.paths.lock);
    if (lock.status === "busy") {
      log(`a supervisor for ${s.repo} is already running outside this service; stop it, then install (its pid is in ${s.paths.health})`);
      return 1;
    }
    if (lock.status === "unavailable") { log(`cannot lock ${s.paths.lock}, so the supervisor could not start`); return 1; }
    lock.release();
  }
  mkdirSync(dirname(s.log), { recursive: true });
  if (process.platform === "linux") {
    if (!await systemd.install(systemdSpec(s), log)) return 1;
  } else {
    await unload(s);
    const plist = writeAgent(s.label, renderPlist(s));
    const started = launchctl("bootstrap", domain(), plist);
    if (!started.ok) {
      unlinkSync(plist);
      log(`launchctl could not load ${s.label}: ${started.err}`);
      return 1;
    }
    log(`loaded ${plist}`);
  }
  const services = servicesFile(s);
  if (!existsSync(services)) {
    mkdirSync(dirname(services), { recursive: true });
    writeFileSync(services, "[]\n");
  }
  registerService(services, registryRow(s));
  log(`${s.label} runs now and starts at each ${process.platform === "linux" ? "boot" : "login"}; log: ${s.log}`);
  return 0;
}

async function uninstall(s: SupervisorService): Promise<number> {
  sayWaiting(s);
  if (process.platform === "linux") await systemd.uninstall(systemdSpec(s), log);
  else {
    await unload(s);
    const plist = agentPath(s.label);
    if (existsSync(plist)) unlinkSync(plist);
  }
  if (existsSync(servicesFile(s))) unregisterService(servicesFile(s), s.label);
  log(`${s.label} is removed; its log, health and state files stay in ${dirname(s.log)}`);
  return 0;
}

async function status(s: SupervisorService): Promise<number> {
  if (process.platform === "linux") return await systemd.status(systemdSpec(s), log) ? 0 : 1;
  const r = launchctl("print", `${domain()}/${s.label}`);
  if (!r.ok) { log(`${s.label} is not loaded`); return 1; }
  for (const line of r.out.split("\n").filter(l => /^\t(?:state|pid|runs|last exit code) =/.test(l))) log(line.trim());
  log(`log: ${s.log}`);
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const verb = installVerb(argv, "InstallSupervise", { extra: ["--repo"] });
  const at = argv.indexOf("--repo"), repo = at < 0 ? undefined : argv[at + 1];
  if (!repo || !REPO.test(repo)) { console.error("usage: bun InstallSupervise.ts --repo owner/name [--status | --uninstall]"); return 2; }
  if (process.platform !== "darwin" && process.platform !== "linux") { log(`unsupported platform ${process.platform}: macOS and Linux only`); return 1; }
  const asked = supervisorService(repo);
  const owner = installedSupervisors().find(i => i.label === asked.label)?.repo;
  if (owner && owner.toLowerCase() !== repo.toLowerCase()) {
    log(`${asked.label} belongs to ${owner}. ${repo} would get the same service name and state files, so this machine can hold only one of them. Nothing was changed.`);
    return 1;
  }
  if (verb === "--uninstall") return uninstall(asked);
  if (verb === "--status") return status(asked);
  const config = loadOrchestrate(reposFile({ LIFEOS_DIR: asked.workDir }));
  const known = config.repos.find(r => r.repo.toLowerCase() === repo.toLowerCase())?.repo;
  if (!known) { log(`${repo} is not in the orchestrate config`); return 1; }
  principalLogin(principalFile({ LIFEOS_DIR: asked.workDir })); // without it every pass ends before it starts any work
  return install(supervisorService(known));
}

if (import.meta.main) {
  try { process.exit(await main(process.argv)); }
  catch (error) { log(error instanceof Error ? error.message : String(error)); process.exit(1); }
}
