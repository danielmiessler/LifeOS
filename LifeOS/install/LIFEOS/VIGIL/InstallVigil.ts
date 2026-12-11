#!/usr/bin/env bun
/** Install or remove Vigil's scheduled tick: a launchd plist (com.lifeos.vigil) on macOS, the vigil-tick workflow on Linux (linuxMain). The plist names the install this script resolves (LIFEOS/TOOLS/Paths, honouring CLAUDE_CONFIG_DIR) and an absolute Bun path whose directory leads the plist's PATH, never a fixed ~/.claude or a bare bun. An install whose `vigil-tick` workflow is enabled runs the tick there instead, and this installer refuses to add a second clock beside it (Workflows ISA ISC-275). @version 0.0.4.0 */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { invariant } from "../TOOLS/Invariant";
import { installVerb } from "../TOOLS/lib/InstallVerb";
import { claudeDirFor, defaultClaudeDir, lifeosDirFor } from "../TOOLS/Paths";
import { loadDefinitionFile } from "../WORKFLOWS/engine/format";
import { definitionsDir } from "../WORKFLOWS/engine/paths";

const HOME = process.env.HOME ?? homedir();
const TEMPLATE = join(import.meta.dir, "com.lifeos.vigil.plist.template");
const TARGET = join(HOME, "Library/LaunchAgents/com.lifeos.vigil.plist");
const LABEL = "com.lifeos.vigil";
/** The workflow that carries the tick when the install has one; Tick.ts has no lock, so two clocks would route, and text, twice. */
export const workflowDefinition = (dir = definitionsDir()) => join(dir, "vigil-tick.workflow.yaml");
/** The shipped template is paused (enabled: false) so a Mac's dispatcher never runs it beside the plist; only an enabled one carries the tick.
 *  An unreadable definition counts as carrying it, so this guard never adds a second clock. public issue #2871, @MatiasBarboza */
export function workflowRunsTick(path = workflowDefinition()): boolean {
  if (!existsSync(path)) return false;
  try { return loadDefinitionFile(path).def.enabled !== false; } catch { return true; }
}
const WORKFLOW_CLI = join(import.meta.dir, "..", "WORKFLOWS", "workflow.ts");
const SCHEDULE_CLI = join(import.meta.dir, "..", "WORKFLOWS", "engine", "schedule-install.ts");
const DISPATCHER_UNIT = "com.lifeos.workflows-dispatcher.service";

/** launchd starts the tick with no shell profile, so the plist carries the Bun directory first and these system directories after it. */
const SYSTEM_PATH = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;");

/** The plist text for one install. Pure: the caller passes the environment, home and Bun binary, so it can be rendered and read back without touching launchd. */
export function renderPlist(o: { env: Record<string, string | undefined>; home: string; bun: string; template?: string }): string {
  const root = claudeDirFor(o.env, o.home), lifeos = lifeosDirFor(o.env, o.home);
  const extra: [string, string][] = [];
  if (o.env.CLAUDE_CONFIG_DIR !== undefined || root !== defaultClaudeDir(o.home)) extra.push(["CLAUDE_CONFIG_DIR", root]);
  if (lifeos !== join(root, "LIFEOS")) extra.push(["LIFEOS_DIR", lifeos]);
  const path = [...new Set([dirname(o.bun), ...SYSTEM_PATH])].join(":");
  const body = (o.template ?? readFileSync(TEMPLATE, "utf8"))
    .replaceAll("{{BUN}}", () => xml(o.bun)).replaceAll("{{TICK}}", () => xml(join(lifeos, "VIGIL", "Tick.ts")))
    .replaceAll("{{PATH}}", () => xml(path)).replaceAll("{{EXTRA_ENV}}", () => extra.map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`).join(""))
    .replaceAll("{{HOME}}", () => xml(o.home));
  invariant(!body.includes("{{"), "every plist placeholder is filled");
  invariant(body.includes("LIFEOS_NOTIFICATION_CHANNEL"), "materialized plist is headless");
  return body;
}

export type Runner = (argv: string[]) => Promise<{ ok: boolean; out: string; err: string }>;

/** Linux: the tick is the vigil-tick workflow, seeded from the shipped USER template by ScaffoldUser, resumed here and registered
 *  with the Workflows engine's schedule-install, which keeps the one dispatcher as a systemd --user service. No job of its own.
 *  Public issue #2871. */
export async function linuxMain(arg: string | undefined, runner: Runner = run): Promise<void> {
  const log = (m: string) => console.log(`[InstallVigil] ${m}`);
  const def = workflowDefinition();
  const fail = (m: string): never => { log(m); process.exit(1); };
  if (!existsSync(def)) {
    if (arg === "--uninstall") { log(`no ${def}; nothing to remove`); return; }
    fail(`no ${def}: the LifeOS installer's ScaffoldUser step seeds the shipped vigil-tick workflow; run it, then re-run this`);
  }
  if (arg === "--status") {
    const on = workflowRunsTick(def), up = (await runner(["systemctl", "--user", "is-active", "--quiet", DISPATCHER_UNIT])).ok;
    log(`vigil-tick workflow ${on ? "enabled" : "paused"} · ${DISPATCHER_UNIT} ${up ? "active" : "not active"}`);
    if (!on || !up) process.exit(1);
    return;
  }
  if (arg === "--uninstall") {
    const r = await runner([process.execPath, WORKFLOW_CLI, "pause", "vigil-tick", "--until", "Vigil is installed again on this machine (InstallVigil.ts)", "--json"]);
    if (!r.ok) fail(`could not pause vigil-tick: ${(r.err || r.out).trim()}`);
    log("vigil-tick paused; the dispatcher no longer starts the tick");
    return;
  }
  if (!workflowRunsTick(def)) {
    const r = await runner([process.execPath, WORKFLOW_CLI, "resume", "vigil-tick", "--json"]);
    if (!r.ok) fail(`could not resume vigil-tick: ${(r.err || r.out).trim()}`);
  }
  const s = await runner([process.execPath, SCHEDULE_CLI, "install", "vigil-tick"]);
  if (!s.ok) fail(`schedule-install failed: ${(s.err || s.out).trim()}`);
  log(`vigil-tick registered with the Workflows dispatcher (${DISPATCHER_UNIT}, every 5 minutes)`);
}

async function run(args: string[]) {
  const p = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(p.stdout).text(), err = await new Response(p.stderr).text();
  return { ok: await p.exited === 0, out, err };
}

async function main() {
  const arg = installVerb(process.argv, "InstallVigil");
  if (process.platform === "linux") return linuxMain(arg);
  const uid = (await run(["id", "-u"])).out.trim();
  if (arg === "--uninstall") {
    if (existsSync(TARGET)) {
      await run(["launchctl", "bootout", `gui/${uid}`, TARGET]);
      invariant(TARGET.endsWith(`${LABEL}.plist`), "uninstall target is Vigil plist");
      unlinkSync(TARGET);
    }
    console.log(`[InstallVigil] removed ${LABEL}`);
    return;
  }
  if (arg === "--status") {
    const r = await run(["launchctl", "print", `gui/${uid}/${LABEL}`]);
    console.log(r.ok ? r.out.split("\n").find((x) => x.includes("state ="))?.trim() ?? "loaded" : `${LABEL} not loaded`);
    if (!r.ok) process.exit(1);
    return;
  }
  if (workflowRunsTick()) {
    console.log(`[InstallVigil] the tick runs as the vigil-tick workflow (${workflowDefinition()}); not installing ${LABEL} beside it. Schedule: bun LIFEOS/WORKFLOWS/engine/schedule-install.ts install vigil-tick`);
    return;
  }
  invariant(TARGET.endsWith(`${LABEL}.plist`), "install target is Vigil plist");
  mkdirSync(dirname(TARGET), { recursive: true });
  mkdirSync(join(HOME, ".local/state/lifeos/vigil"), { recursive: true });
  // The bun on PATH is usually a stable link (/opt/homebrew/bin/bun, ~/.bun/bin/bun) that survives an upgrade; execPath
  // can be a versioned Cellar path an upgrade deletes. Without one on PATH, the Bun running this installer is the answer.
  const body = renderPlist({ env: process.env, home: HOME, bun: Bun.which("bun") ?? process.execPath });
  if (existsSync(TARGET)) await run(["launchctl", "bootout", `gui/${uid}`, TARGET]);
  writeFileSync(TARGET, body);
  const r = await run(["launchctl", "bootstrap", `gui/${uid}`, TARGET]);
  if (!r.ok) throw new Error(`bootstrap failed: ${r.err.trim()}`);
  console.log(`[InstallVigil] ${LABEL} active (every 300 seconds)`);
}
if (import.meta.main) main().catch((e) => { console.error(`[InstallVigil] Fatal: ${e}`); process.exit(1); });
