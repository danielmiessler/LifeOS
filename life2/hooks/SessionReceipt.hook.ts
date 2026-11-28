#!/usr/bin/env bun
// SessionReceipt: SessionEnd hook that refreshes the session ledger and the Pulse sessions page.
// It runs `SessionLedger build --apply` and nothing else. It never blocks the end of a session: on any
// error it appends one line (time and message, no session content) to USER/STATE/life2-sessions.log and exits 0.
//
// Installed as <configRoot>/hooks/life2/SessionReceipt.hook.ts with tools/ beside it; in the repository the
// tool is at ../tools. The tool is therefore located at run time instead of imported, so this file resolves in
// both layouts.
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const home = process.env.HOME || process.env.USERPROFILE || homedir();
const userRoot = process.env.LIFE2_USER || join(process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "LIFEOS", "USER");

function log(message: string): void {
  try {
    const dir = join(userRoot, "STATE");
    mkdirSync(dir, { recursive: true });
    const line = `${new Date().toISOString()} ${message.replace(/\s+/g, " ").slice(0, 300)}\n`;
    appendFileSync(join(dir, "life2-sessions.log"), line);
  } catch {
    // the log is best effort; the session end must not fail
  }
}

try {
  const tool = [join(import.meta.dir, "tools", "SessionLedger.ts"), join(import.meta.dir, "..", "tools", "SessionLedger.ts")].find((p) => existsSync(p));
  if (!tool) {
    log("SessionReceipt: SessionLedger.ts not found beside the hook");
  } else {
    const p = Bun.spawnSync([process.execPath, tool, "build", "--apply", "--user", userRoot], {
      env: process.env as Record<string, string>,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      timeout: 25_000,
    });
    if (p.exitCode !== 0) {
      const first = p.stderr.toString().trim().split("\n")[0] ?? "";
      log(`SessionReceipt: build failed (exit ${p.exitCode ?? "killed"}) ${first}`);
    }
  }
} catch (e) {
  log(`SessionReceipt: ${e instanceof Error ? e.message : String(e)}`);
}
process.exit(0);
