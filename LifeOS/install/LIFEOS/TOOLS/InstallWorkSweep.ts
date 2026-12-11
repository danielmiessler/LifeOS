#!/usr/bin/env bun
/**
 * @version 1.0.3.9
 * InstallWorkSweep.ts — Materialize the WorkSweep scheduler unit(s) and bootstrap them.
 *
 *   bun ~/.claude/LIFEOS/TOOLS/InstallWorkSweep.ts             # install
 *   bun ~/.claude/LIFEOS/TOOLS/InstallWorkSweep.ts --uninstall # remove
 *   bun ~/.claude/LIFEOS/TOOLS/InstallWorkSweep.ts --status    # check
 *
 * Two backends, chosen by process.platform — the same split PULSE/manage.sh
 * already uses for Pulse itself (public PR #1692, @takanorinishida):
 *
 *   darwin: substitutes {{HOME}}/{{BUN}}/{{BUN_DIR}} into
 *     com.lifeos.worksweep.plist.template, writes
 *     ~/Library/LaunchAgents/com.lifeos.worksweep.plist, runs `launchctl bootstrap`.
 *   linux: substitutes the same placeholders into
 *     com.lifeos.worksweep.{service,timer}.template, writes them to
 *     ~/.config/systemd/user/, and enables the timer with `systemctl --user`.
 *     Needs `loginctl enable-linger` to survive logout — the same requirement
 *     PULSE/manage.sh documents for com.lifeos.pulse.
 *
 * The darwin path is unchanged: linux support is a second branch beside it, not
 * a replacement. Both are idempotent — install tears down the prior unit first.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync } from "fs";
import { join } from "path";
import { homedir } from "node:os";
import { durableClaudeDir, getClaudeDir, lifeosDirFor, lifeosPath } from "./Paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord
import { installVerb } from "./lib/InstallVerb";
import { withRootEnv } from "./lib/PlistRootEnv";
import { renderServiceTemplate, systemctl } from "./lib/SystemdUser";

declare const Bun: { spawn: (cmd: string[], opts?: any) => any };

const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir();
const CONFIG_ROOT = durableClaudeDir();
// A direct install can have a standalone LIFEOS_DIR. A slot follows its durable config root.
const LIFEOS_ROOT = lifeosDirFor(
  CONFIG_ROOT === getClaudeDir() ? process.env : { CLAUDE_CONFIG_DIR: CONFIG_ROOT },
  homedir(),
);
const ROOT_ENV = { ...process.env, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR || CONFIG_ROOT };
const LABEL = "com.lifeos.worksweep";
const IS_LINUX = process.platform === "linux";

// darwin (launchd)
const TEMPLATE_PATH = lifeosPath("TOOLS", "com.lifeos.worksweep.plist.template");
const LAUNCH_AGENTS_DIR = join(HOME, "Library", "LaunchAgents");
const TARGET_PLIST = join(LAUNCH_AGENTS_DIR, "com.lifeos.worksweep.plist");

// linux (systemd --user)
const SERVICE_TEMPLATE_PATH = lifeosPath("TOOLS", "com.lifeos.worksweep.service.template");
const TIMER_TEMPLATE_PATH = lifeosPath("TOOLS", "com.lifeos.worksweep.timer.template");
const SYSTEMD_USER_DIR = join(HOME, ".config", "systemd", "user");
const TARGET_SERVICE = join(SYSTEMD_USER_DIR, `${LABEL}.service`);
const TARGET_TIMER = join(SYSTEMD_USER_DIR, `${LABEL}.timer`);
const TIMER_UNIT = `${LABEL}.timer`;

async function uid(): Promise<string> {
  const proc = Bun.spawn(["id", "-u"], { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return out.trim();
}

async function username(): Promise<string> {
  // `id -un` rather than process.env.USER — USER isn't guaranteed to be set in a
  // non-interactive shell, and `loginctl enable-linger ""` fails on the empty string.
  const proc = Bun.spawn(["id", "-un"], { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return out.trim();
}

async function run(cmd: string[]): Promise<{ ok: boolean; out: string; err: string }> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  const exit = await proc.exited;
  return { ok: exit === 0, out, err };
}

function materialize(templatePath: string, bunPath: string, bunDir: string): string {
  const values: Record<string, string> = {
    "{{HOME}}/.claude/LIFEOS": LIFEOS_ROOT,
    "{{HOME}}/.claude": CONFIG_ROOT,
    "{{HOME}}": HOME,
    "{{BUN}}": bunPath,
    "{{BUN_DIR}}": bunDir,
  };
  const substitute = (text: string) => text.replace(/\{\{HOME\}\}(?:\/\.claude(?:\/LIFEOS\b)?)?|\{\{BUN(?:_DIR)?\}\}/g, (token) => {
    const value = values[token]!;
    return templatePath === TEMPLATE_PATH ? value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") : value;
  });
  const template = readFileSync(templatePath, "utf-8");
  return templatePath === SERVICE_TEMPLATE_PATH ? renderServiceTemplate(template, substitute, ROOT_ENV, HOME) : substitute(template);
}

async function launchctl(args: string[]): Promise<{ ok: boolean; out: string; err: string }> {
  const proc = Bun.spawn(["launchctl", ...args], { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  const exit = await proc.exited;
  return { ok: exit === 0, out, err };
}

async function detectBun(): Promise<string> {
  // Detect bun via `which bun` — survives different install paths (homebrew, ~/.bun, asdf).
  const proc = Bun.spawn(["which", "bun"], { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  const path = out.trim();
  if (!path) throw new Error("bun not found in PATH — install bun first");
  return path;
}

async function install(): Promise<void> {
  if (!existsSync(TEMPLATE_PATH)) {
    console.error(`[InstallWorkSweep] template missing at ${TEMPLATE_PATH}`);
    process.exit(1);
  }
  const bunPath = await detectBun();
  const bunDir = bunPath.replace(/\/bun$/, "");
  console.log(`[InstallWorkSweep] detected bun at ${bunPath}`);
  const materialized = materialize(TEMPLATE_PATH, bunPath, bunDir);
  if (!existsSync(LAUNCH_AGENTS_DIR)) mkdirSync(LAUNCH_AGENTS_DIR, { recursive: true });

  // Idempotent bootout (ignore failures — first install has nothing to remove)
  const u = await uid();
  if (existsSync(TARGET_PLIST)) {
    await launchctl(["bootout", `gui/${u}`, TARGET_PLIST]);
  }

  writeFileSync(TARGET_PLIST, withRootEnv(materialized, ROOT_ENV, HOME)); // the install-root variables (public issue #2812, @ronaldomt)
  console.log(`[InstallWorkSweep] wrote ${TARGET_PLIST}`);

  const r = await launchctl(["bootstrap", `gui/${u}`, TARGET_PLIST]);
  if (!r.ok) {
    console.error(`[InstallWorkSweep] bootstrap failed: ${r.err.trim()}`);
    process.exit(1);
  }
  console.log(`[InstallWorkSweep] launchd bootstrap OK — ${LABEL} active`);

  const status = await launchctl(["print", `gui/${u}/${LABEL}`]);
  if (status.ok) {
    const stateLine = status.out.split("\n").find((l) => l.includes("state ="));
    console.log(`[InstallWorkSweep] ${stateLine?.trim() ?? "state unknown"}`);
  }
}

async function uninstall(): Promise<void> {
  const u = await uid();
  if (existsSync(TARGET_PLIST)) {
    const r = await launchctl(["bootout", `gui/${u}`, TARGET_PLIST]);
    console.log(`[InstallWorkSweep] bootout ${r.ok ? "OK" : "FAILED: " + r.err.trim()}`);
    try { unlinkSync(TARGET_PLIST); console.log(`[InstallWorkSweep] removed ${TARGET_PLIST}`); } catch {}
  } else {
    console.log(`[InstallWorkSweep] no plist at ${TARGET_PLIST} — nothing to do`);
  }
}

async function status(): Promise<void> {
  const u = await uid();
  const r = await launchctl(["print", `gui/${u}/${LABEL}`]);
  if (!r.ok) {
    console.log(`[InstallWorkSweep] ${LABEL} not loaded`);
    process.exit(1);
  }
  console.log(r.out);
}

// ── linux (systemd --user) ──

async function requireUserManager(): Promise<void> {
  const state = await systemctl(["is-system-running"]);
  // A reachable manager can report a nonzero status such as degraded or starting.
  const reported = state.out.trim();
  if (state.ok || /^(initializing|starting|degraded|maintenance|stopping)$/.test(reported)) return;
  throw new Error(`systemd user manager is unavailable: ${state.err.trim() || reported || "no response from user bus"}`);
}

async function installLinux(): Promise<void> {
  if (!existsSync(SERVICE_TEMPLATE_PATH) || !existsSync(TIMER_TEMPLATE_PATH)) {
    console.error(`[InstallWorkSweep] template missing — expected ${SERVICE_TEMPLATE_PATH} and ${TIMER_TEMPLATE_PATH}`);
    process.exit(1);
  }
  const bunPath = await detectBun();
  const bunDir = bunPath.replace(/\/bun$/, "");
  console.log(`[InstallWorkSweep] detected bun at ${bunPath}`);

  await requireUserManager();
  if (!existsSync(SYSTEMD_USER_DIR)) mkdirSync(SYSTEMD_USER_DIR, { recursive: true });

  // Idempotent teardown (ignore failures — first install has nothing to remove)
  await systemctl(["disable", "--now", TIMER_UNIT]);

  writeFileSync(TARGET_SERVICE, materialize(SERVICE_TEMPLATE_PATH, bunPath, bunDir));
  writeFileSync(TARGET_TIMER, materialize(TIMER_TEMPLATE_PATH, bunPath, bunDir));
  console.log(`[InstallWorkSweep] wrote ${TARGET_SERVICE}`);
  console.log(`[InstallWorkSweep] wrote ${TARGET_TIMER}`);

  // Both results are checked, with SystemdUser.ts's wording (public issue #2873, @drpaulobernardy).
  const reload = await systemctl(["daemon-reload"]);
  if (!reload.ok) {
    console.error(`[InstallWorkSweep] daemon-reload failed: ${reload.err.trim()}`);
    process.exit(1);
  }
  const linger = await run(["loginctl", "enable-linger", await username()]);
  if (!linger.ok) console.error(`[InstallWorkSweep] note: enable-linger failed (${linger.err.trim() || "no detail"}); units stop at logout`);

  const r = await systemctl(["enable", "--now", TIMER_UNIT]);
  if (!r.ok) {
    console.error(`[InstallWorkSweep] enable --now failed: ${r.err.trim()}`);
    process.exit(1);
  }
  console.log(`[InstallWorkSweep] systemd timer enabled — ${TIMER_UNIT} active`);

  const list = await systemctl(["list-timers", TIMER_UNIT, "--no-pager"]);
  if (list.ok) console.log(list.out.trim());
}

async function uninstallLinux(): Promise<void> {
  await requireUserManager();
  await systemctl(["disable", "--now", TIMER_UNIT]);
  let removed = false;
  for (const f of [TARGET_SERVICE, TARGET_TIMER]) {
    if (existsSync(f)) {
      try { unlinkSync(f); console.log(`[InstallWorkSweep] removed ${f}`); removed = true; } catch {}
    }
  }
  if (!removed) console.log(`[InstallWorkSweep] no unit files found — nothing to do`);
  await systemctl(["daemon-reload"]);
}

async function statusLinux(): Promise<void> {
  const r = await systemctl(["status", TIMER_UNIT, "--no-pager"]);
  console.log(r.out || r.err);
  const list = await systemctl(["list-timers", TIMER_UNIT, "--no-pager"]);
  if (list.ok) console.log(list.out.trim());
  if (!r.ok) process.exit(1);
}

async function main(): Promise<void> {
  const arg = installVerb(process.argv, "InstallWorkSweep");
  if (arg === "--uninstall") return IS_LINUX ? uninstallLinux() : uninstall();
  if (arg === "--status") return IS_LINUX ? statusLinux() : status();
  return IS_LINUX ? installLinux() : install();
}

if (import.meta.main) {
  main().catch((err) => { console.error(`[InstallWorkSweep] Fatal: ${err}`); process.exit(1); });
}
