#!/usr/bin/env bun
/**
 * @version 1.0.1.2
 * InstallModelSync.ts - Materialize com.lifeos.modelsync.plist.template and bootstrap it.
 *
 * macOS installs the launchd plist. Linux installs a systemd --user oneshot service plus a timer at
 * 05:10 (public issue #2416, @selinium: this installer only knew launchctl, so the one non-opt-in
 * scheduled service never installed on Linux). Exactly one backend runs, picked by backendFor().
 * Every launchd line below is unchanged by that port.
 *
 *   bun ~/.claude/LIFEOS/TOOLS/InstallModelSync.ts             # install
 *   bun ~/.claude/LIFEOS/TOOLS/InstallModelSync.ts --uninstall # remove
 *   bun ~/.claude/LIFEOS/TOOLS/InstallModelSync.ts --status    # check
 */

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getClaudeDir, lifeosPath } from "./Paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord
import { installVerb } from "./lib/InstallVerb";
import { withRootEnv } from "./lib/PlistRootEnv";
import * as systemd from "./lib/SystemdUser";

const HOME = homedir();
const LABEL = "com.lifeos.modelsync";
const TEMPLATE = lifeosPath("TOOLS", `${LABEL}.plist.template`);
const TARGET = join(HOME, "Library", "LaunchAgents", `${LABEL}.plist`);

async function sh(cmd: string[]): Promise<{ exit: number; out: string }> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
  return { exit: await proc.exited, out };
}

/** Which scheduler this platform uses. One answer per platform, so exactly one install path runs. */
export function backendFor(platform: NodeJS.Platform = process.platform): "systemd" | "launchd" {
  return platform === "linux" ? "systemd" : "launchd";
}

export function renderLaunchdPlist(template: string, bunBin: string, userDir?: string): string {
  const values: Record<string, string> = {
    "{{HOME}}/.claude/LIFEOS": lifeosPath(),
    "{{HOME}}/.claude": getClaudeDir(),
    "{{HOME}}": HOME,
    "{{BUN}}": bunBin,
    "{{BUN_DIR}}": dirname(bunBin),
  };
  if (userDir !== undefined) values["{{USER_DIR}}"] = userDir;
  const plist = template.replace(/\{\{HOME\}\}(?:\/\.claude(?:\/LIFEOS\b)?)?|\{\{BUN(?:_DIR)?\}\}|\{\{USER_DIR\}\}/g, (token) =>
    (values[token] ?? token).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
  );
  return withRootEnv(plist);
}

export function lintLaunchdPlist(plist: string): void {
  const result = Bun.spawnSync(["plutil", "-lint", "--", "-"], { stdin: new TextEncoder().encode(plist) });
  if (result.exitCode !== 0) {
    const detail = (result.stderr.toString() || result.stdout.toString()).trim();
    throw new Error(`invalid launchd plist: ${detail}`);
  }
}

/**
 * The systemd --user unit for the daily job, mirroring the plist: ModelSync --daily at 05:10 local,
 * headless (a scheduled job never voices), the same PATH shape and working directory.
 * public issue #2416, @selinium
 */
export function linuxSpec(bunBin: string): systemd.UnitSpec {
  return {
    label: LABEL,
    description: "LifeOS model sync (lineup + prices)",
    exec: [bunBin, lifeosPath("TOOLS", "ModelSync.ts"), "--daily"],
    logPath: lifeosPath("MEMORY", "OBSERVABILITY", "model-sync-systemd.log"),
    workingDirectory: getClaudeDir(),
    environment: {
      PATH: `${dirname(bunBin)}:${HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin`,
      LIFEOS_NOTIFICATION_CHANNEL: "headless",
    },
    schedule: { kind: "calendar", hour: 5, minute: 10 },
  };
}

// First sync now, best-effort: a fresh install has no snapshot until 05:10 and
// the shipped price table may be older than the 14d gate, so /ic would open red
// on a clean box. Network failure logs and continues — never fails the install.
// Both backends run it. The failure line is the first non-banner line of the output
// (public issue #2416, @selinium: the last line of a Bun crash is the `Bun v…` banner).
async function firstSync(bunBin: string): Promise<void> {
  const first = await sh([bunBin, lifeosPath("TOOLS", "ModelSync.ts"), "--sync"]);
  const lines = first.out.split("\n").map((l) => l.trim()).filter(Boolean);
  const why = lines.find((l) => !/^Bun v\d/.test(l)) ?? lines.pop() ?? "";
  console.log(first.exit === 0 ? "First sync: done" : `First sync skipped (${why}) — the daily job will retry`);
}

export async function linuxMain(): Promise<void> {
  const arg = installVerb(process.argv, "InstallModelSync");
  const bunBin = Bun.which("bun") ?? process.execPath;
  const spec = linuxSpec(bunBin);
  const log = (m: string) => console.log(`[InstallModelSync] ${m}`);
  if (arg === "--uninstall") { await systemd.uninstall(spec, log); return; }
  if (arg === "--status") { if (!(await systemd.status(spec, log))) process.exit(1); return; }
  if (!(await systemd.install(spec, log))) process.exit(1);
  log(`Installed ${LABEL} (daily 05:10)`);
  await firstSync(bunBin);
}

async function darwinMain(): Promise<void> {
  const uid = (await sh(["id", "-u"])).out.trim();
  const domain = `gui/${uid}`;

  installVerb(process.argv, "InstallModelSync");
  if (process.argv.includes("--status")) {
    const listed = await sh(["launchctl", "print", `${domain}/${LABEL}`]);
    console.log(existsSync(TARGET) ? `plist: ${TARGET}` : "plist: not installed");
    console.log(listed.exit === 0 ? "launchd: loaded" : "launchd: not loaded");
    process.exit(0);
  }

  if (process.argv.includes("--uninstall")) {
    await sh(["launchctl", "bootout", domain, TARGET]);
    if (existsSync(TARGET)) unlinkSync(TARGET);
    console.log(`Uninstalled ${LABEL}`);
    process.exit(0);
  }

  const bunBin = Bun.which("bun") ?? process.execPath;
  const plist = renderLaunchdPlist(readFileSync(TEMPLATE, "utf8"), bunBin);
  lintLaunchdPlist(plist);

  mkdirSync(dirname(TARGET), { recursive: true });
  writeFileSync(TARGET, plist);
  await sh(["launchctl", "bootout", domain, TARGET]); // idempotent reinstall
  const boot = await sh(["launchctl", "bootstrap", domain, TARGET]);
  if (boot.exit !== 0) {
    console.error(`bootstrap failed: ${boot.out}`);
    process.exit(1);
  }
  console.log(`Installed ${LABEL} (daily 05:10) → ${TARGET}`);

  await firstSync(bunBin);
}

// Guarded so a test can import backendFor/linuxSpec without installing anything.
if (import.meta.main) {
  await (backendFor() === "systemd" ? linuxMain() : darwinMain());
}
