#!/usr/bin/env bun
// CfEnv.ts — the old name of Airlock (LIFEOS/TOOLS/Airlock.ts), renamed 2026-10-28.
// Project deploy scripts still call this path, so it runs Airlock with the same arguments,
// stdin, stdout and stderr, and exits with Airlock's exit code. New callers use Airlock.ts.
// A stop signal sent to this process reaches Airlock too, so a caller that kills the pid it
// spawned stops the deploy (audit 2026-10-28: a SIGTERM orphaned the child).
import { join } from "node:path";

let child: ReturnType<typeof Bun.spawn>;
try {
  child = Bun.spawn([process.execPath, join(import.meta.dir, "Airlock.ts"), ...process.argv.slice(2)], {
    stdin: "inherit", stdout: "inherit", stderr: "inherit",
  });
} catch (e) {
  console.error(`CfEnv.ts (Airlock's old name): could not start Airlock.ts: ${(e as Error).message}`);
  process.exit(1);
}
const SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
for (const sig of SIGNALS) process.on(sig, () => child.kill(sig));
const code = await child.exited;
const signal = child.signalCode;
const SIGNAL_NUMBER: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };
process.exit(signal ? 128 + (SIGNAL_NUMBER[signal] ?? 0) : code);
