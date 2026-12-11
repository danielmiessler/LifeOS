#!/usr/bin/env bun
/**
 * @version 1.0.3.10
 * InstallCoach.ts — Materialize com.lifeos.coach.plist.template and bootstrap it.
 *
 *   bun ~/.claude/LIFEOS/TOOLS/InstallCoach.ts             # install
 *   bun ~/.claude/LIFEOS/TOOLS/InstallCoach.ts --uninstall # remove
 *   bun ~/.claude/LIFEOS/TOOLS/InstallCoach.ts --status    # check
 *
 * Reads $HOME, substitutes {{HOME}}/{{BUN}}/{{BUN_DIR}} in the template, writes
 * ~/Library/LaunchAgents/com.lifeos.coach.plist, and runs `launchctl bootstrap`.
 *
 * Opt-in daily job that runs the CoachLoop miner at a configured local time. A fresh install
 * that never runs this is clean, not broken (CL-9). Idempotent — re-running
 * install bootouts the prior load before bootstrapping the fresh plist.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync } from "fs";
import { join } from "path";
import { homedir } from "node:os";
import { getClaudeDir, lifeosPath } from "./Paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord
import { installVerb } from "./lib/InstallVerb";
import { withRootEnv } from "./lib/PlistRootEnv";

declare const Bun: { spawn: (cmd: string[], opts?: any) => any };

const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir();
const TEMPLATE_PATH = lifeosPath("TOOLS", "com.lifeos.coach.plist.template");
const LAUNCH_AGENTS_DIR = join(HOME, "Library", "LaunchAgents");
const TARGET_PLIST = join(LAUNCH_AGENTS_DIR, "com.lifeos.coach.plist");
const LABEL = "com.lifeos.coach";
const CONFIG_PATH = lifeosPath("USER", "CONFIG", "coach.json");

export function coachSchedule(path = CONFIG_PATH): { hour: number; minute: number } | null {
  if (!existsSync(path)) return null;
  const config = JSON.parse(readFileSync(path, "utf8")) as { schedule?: unknown } | null;
  if (config?.schedule === undefined) return null;
  const match = typeof config.schedule === "string" && /^([01]\d|2[0-3]):([0-5]\d)$/.exec(config.schedule);
  if (!match) throw new Error("coach.json schedule must be a local HH:MM time");
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

async function uid(): Promise<string> {
  const proc = Bun.spawn(["id", "-u"], { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return out.trim();
}

async function launchctl(args: string[]): Promise<{ ok: boolean; out: string; err: string }> {
  const proc = Bun.spawn(["launchctl", ...args], { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  const exit = await proc.exited;
  return { ok: exit === 0, out, err };
}

async function detectBun(): Promise<string> {
  const proc = Bun.spawn(["which", "bun"], { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  const path = out.trim();
  if (!path) throw new Error("bun not found in PATH — install bun first");
  return path;
}

async function install(): Promise<void> {
  const schedule = coachSchedule();
  if (!schedule) {
    console.log("[InstallCoach] Set schedule (local HH:MM) in USER/CONFIG/coach.json to enable the daily job.");
    return;
  }
  if (!existsSync(TEMPLATE_PATH)) {
    console.error(`[InstallCoach] template missing at ${TEMPLATE_PATH}`);
    process.exit(1);
  }
  const bunPath = await detectBun();
  const bunDir = bunPath.replace(/\/bun$/, "");
  console.log(`[InstallCoach] detected bun at ${bunPath}`);
  const template = readFileSync(TEMPLATE_PATH, "utf-8");
  const materialized = template
    .replace(/\{\{HOME\}\}\/\.claude/g, getClaudeDir()) // the resolved install root before bare {{HOME}} (public issue #2812, @ronaldomt)
    .replace(/\{\{HOME\}\}/g, HOME)
    .replace(/\{\{BUN\}\}/g, bunPath)
    .replace(/\{\{BUN_DIR\}\}/g, bunDir)
    .replace(/(<key>Hour<\/key>\s*<integer>)\d+/, (_, prefix: string) => prefix + schedule.hour)
    .replace(/(<key>Minute<\/key>\s*<integer>)\d+/, (_, prefix: string) => prefix + schedule.minute);
  if (!existsSync(LAUNCH_AGENTS_DIR)) mkdirSync(LAUNCH_AGENTS_DIR, { recursive: true });

  const u = await uid();
  if (existsSync(TARGET_PLIST)) {
    await launchctl(["bootout", `gui/${u}`, TARGET_PLIST]);
  }

  writeFileSync(TARGET_PLIST, withRootEnv(materialized)); // the install-root variables (public issue #2812, @ronaldomt)
  console.log(`[InstallCoach] wrote ${TARGET_PLIST}`);

  const r = await launchctl(["bootstrap", `gui/${u}`, TARGET_PLIST]);
  if (!r.ok) {
    console.error(`[InstallCoach] bootstrap failed: ${r.err.trim()}`);
    process.exit(1);
  }
  console.log(`[InstallCoach] launchd bootstrap OK — ${LABEL} active (daily at the configured local time)`);

  const status = await launchctl(["print", `gui/${u}/${LABEL}`]);
  if (status.ok) {
    const stateLine = status.out.split("\n").find((l) => l.includes("state ="));
    console.log(`[InstallCoach] ${stateLine?.trim() ?? "state unknown"}`);
  }
}

async function uninstall(): Promise<void> {
  const u = await uid();
  if (existsSync(TARGET_PLIST)) {
    const r = await launchctl(["bootout", `gui/${u}`, TARGET_PLIST]);
    console.log(`[InstallCoach] bootout ${r.ok ? "OK" : "FAILED: " + r.err.trim()}`);
    try { unlinkSync(TARGET_PLIST); console.log(`[InstallCoach] removed ${TARGET_PLIST}`); } catch {}
  } else {
    console.log(`[InstallCoach] no plist at ${TARGET_PLIST} — nothing to do`);
  }
}

async function status(): Promise<void> {
  const u = await uid();
  const r = await launchctl(["print", `gui/${u}/${LABEL}`]);
  if (!r.ok) {
    console.log(`[InstallCoach] ${LABEL} not loaded`);
    process.exit(1);
  }
  console.log(r.out);
}

async function main(): Promise<void> {
  const arg = installVerb(process.argv, "InstallCoach");
  if (arg === "--uninstall") return uninstall();
  if (arg === "--status") return status();
  return install();
}

if (import.meta.main) {
  main().catch((err) => { console.error(`[InstallCoach] Fatal: ${err}`); process.exit(1); });
}
