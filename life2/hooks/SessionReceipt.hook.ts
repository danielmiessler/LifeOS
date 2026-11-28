#!/usr/bin/env bun
// SessionReceipt: SessionEnd hook that refreshes this computer's evidence, then the merged ledger and PROJECTS.md.
// It runs `SessionLedger evidence --machine <this machine> --apply`, then `SessionLedger build --apply`, and nothing
// else. It never blocks the end of a session: on any error it appends one line (time and message, no session
// content) to USER/STATE/life2-sessions.log and exits 0.
//
// This machine's id comes from LIFE2_MACHINE, else from machine.json beside the hook (ApplyProfile writes it).
// Installed as <configRoot>/hooks/life2/SessionReceipt.hook.ts with tools/ beside it; in the repository the tool is
// at ../tools. The tool is therefore located at run time instead of imported, so this file resolves in both layouts.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const home = process.env.HOME || process.env.USERPROFILE || homedir();
const userRoot = process.env.LIFE2_USER || join(process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "LIFEOS", "USER");

// The protected-root check lives in lib/profile.ts, which sits at ./lib when installed and ../lib in the repository.
// It is loaded at run time so this file has no static import of either layout; if it cannot be loaded, nothing is logged.
let protectedRoot: ((path: string) => boolean) | null = null;
try {
  const lib = [join(import.meta.dir, "lib", "profile.ts"), join(import.meta.dir, "..", "lib", "profile.ts")].find((p) => existsSync(p));
  if (lib) {
    const m = (await import(lib)) as { isProtectedReal: (path: string, home?: string) => boolean };
    protectedRoot = (path) => m.isProtectedReal(path, home);
  }
} catch {
  // fail closed: no log
}

function log(message: string): void {
  try {
    if (!protectedRoot || protectedRoot(userRoot)) return; // never write under ~/.claude or ~/.config/LIFEOS
    const dir = join(userRoot, "STATE");
    mkdirSync(dir, { recursive: true });
    const line = `${new Date().toISOString()} ${message.replace(/\s+/g, " ").slice(0, 300)}\n`;
    appendFileSync(join(dir, "life2-sessions.log"), line);
  } catch {
    // the log is best effort; the session end must not fail
  }
}

function machineId(): string | null {
  if (process.env.LIFE2_MACHINE) return process.env.LIFE2_MACHINE;
  try {
    const m = (JSON.parse(readFileSync(join(import.meta.dir, "machine.json"), "utf8")) as { machine?: unknown }).machine;
    return typeof m === "string" && m !== "" ? m : null;
  } catch {
    return null;
  }
}

/** Run one SessionLedger command; true when it exited 0, otherwise one log line. */
function step(tool: string, args: string[], timeout: number): boolean {
  const p = Bun.spawnSync([process.execPath, tool, ...args, "--user", userRoot], {
    env: process.env as Record<string, string>,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
    timeout,
  });
  if (p.exitCode === 0) return true;
  const first = p.stderr.toString().trim().split("\n")[0] ?? "";
  log(`SessionReceipt: ${args[0]} failed (exit ${p.exitCode ?? "killed"}) ${first}`);
  return false;
}

try {
  const tool = [join(import.meta.dir, "tools", "SessionLedger.ts"), join(import.meta.dir, "..", "tools", "SessionLedger.ts")].find((p) => existsSync(p));
  const machine = machineId();
  if (!tool) log("SessionReceipt: SessionLedger.ts not found beside the hook");
  else if (!machine) log("SessionReceipt: no machine id (set LIFE2_MACHINE or run ApplyProfile to write machine.json)");
  else if (step(tool, ["evidence", "--machine", machine, "--apply"], 20_000)) step(tool, ["build", "--apply"], 8_000);
} catch (e) {
  log(`SessionReceipt: ${e instanceof Error ? e.message : String(e)}`);
}
process.exit(0);
