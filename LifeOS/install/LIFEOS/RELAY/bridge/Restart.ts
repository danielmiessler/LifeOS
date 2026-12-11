#!/usr/bin/env bun
/**
 * Restart the Relay bridge when it is idle (Relay ISA F51 ISC-532).
 *
 * Sends SIGUSR1 to the running bridge, which stops taking inbox events, lets the turns it runs finish and ack, then
 * exits; launchd's KeepAlive starts the new one on the current code. The signal goes to the bun bridge itself: the
 * launchd job's main process is RelayHost, which exits when its child does but does not forward SIGUSR1.
 *
 *   bun Restart.ts                 signal, wait for the old bridge to exit and a new one to start
 *   bun Restart.ts --wait-min 60   wait longer for a long turn (default 30 minutes)
 *
 * With no bridge running there is nothing to cut off, so it starts the job with `launchctl kickstart` (no -k).
 * It never forces: when the wait runs out it says how to, and exits 2.
 * Exit codes: 0 restarted, 1 could not signal or no new bridge came up, 2 the old bridge is still finishing a turn.
 */
import { execFileSync } from "node:child_process";
import { bridgesInPs } from "../../TOOLS/RelayStatus.ts";

const LABEL = "com.lifeos.relay";

/** Bridge pids from "<pid> <args>" lines (`pgrep -lf` output), matched by the same rule the bridge count uses. */
export function bridgePids(ps: string): number[] {
  return ps.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    return m && bridgesInPs(m[2]!) === 1 ? [Number(m[1])] : [];
  });
}

/** pgrep lists only processes whose args name the bridge; a full `ps` listing past 1 MB threw ENOBUFS (ISC-535). pgrep exits 1 on no match. */
function runningBridges(): number[] {
  try {
    return bridgePids(execFileSync("pgrep", ["-a", "-lf", "RELAY/bridge/index\\.ts"], { encoding: "utf8", timeout: 10_000, maxBuffer: 16 * 1024 * 1024 }));
  } catch (e) {
    if ((e as { status?: number }).status === 1) return [];
    throw e;
  }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main(argv: string[]): Promise<number> {
  const at = argv.indexOf("--wait-min");
  const waitMin = at >= 0 ? Number(argv[at + 1]) : 30;
  if (!Number.isFinite(waitMin) || waitMin <= 0) { console.error("--wait-min takes a positive number of minutes"); return 1; }
  const uid = process.getuid?.();
  if (uid === undefined) { console.error("no user id on this platform; launchd restarts need macOS"); return 1; }
  const target = `gui/${uid}/${LABEL}`;

  const old = runningBridges();
  if (old.length === 0) {
    execFileSync("launchctl", ["kickstart", target], { stdio: "inherit", timeout: 30_000 });
    console.log("no bridge was running; started the job");
  } else {
    for (const pid of old) {
      try { process.kill(pid, "SIGUSR1"); }
      catch (e) { console.error(`could not signal bridge ${pid}: ${(e as NodeJS.ErrnoException).code ?? String(e)}`); return 1; }
    }
    console.log(`sent SIGUSR1 to bridge ${old.join(", ")}; it exits once its running turns finish`);
    const deadline = Date.now() + waitMin * 60_000;
    let nextNote = Date.now() + 60_000;
    while (old.some(alive)) {
      if (Date.now() > deadline) {
        console.error(`bridge ${old.filter(alive).join(", ")} is still finishing a turn after ${waitMin} min (bridge.log: restart_waiting).`);
        console.error(`Wait longer with --wait-min, or force it, which cuts that turn off: launchctl kickstart -k ${target}`);
        return 2;
      }
      if (Date.now() > nextNote) { console.log("still waiting for the running turn to finish"); nextNote = Date.now() + 60_000; }
      await pause(1_000);
    }
    console.log("old bridge exited");
  }

  // launchd throttles a restart to 30 s after the last start (ThrottleInterval), so allow a little more.
  const upBy = Date.now() + 90_000;
  while (Date.now() < upBy) {
    const now = runningBridges().filter((pid) => !old.includes(pid));
    if (now.length) { console.log(`new bridge ${now.join(", ")} is running; expect bridge_starting then inbox_connected in bridge.log`); return 0; }
    await pause(1_000);
  }
  console.error(`no new bridge came up within 90 s; check: bun Install.ts --status`);
  return 1;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
