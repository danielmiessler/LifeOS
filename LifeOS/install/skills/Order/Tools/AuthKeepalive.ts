#!/usr/bin/env bun
/**
 * Keeps the DoorDash session current for authorized orders. One authenticated read a day lets the
 * CLI renew, and `auth status` then says whether it did. Writes one Replay event per run: info while the sign-in is good,
 * high (a text) only when it has lapsed and ordering is stopped. Run by the order-auth-keepalive workflow.
 */
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { getDAName } from "../../../hooks/lib/identity";

const CLI = join(homedir(), ".local", "bin", "dd-cli");
const INTENT = "Summary: Keep the account owner's DoorDash sign-in current for authorized orders\nPurpose: Refresh the order session under standing approval.";

export type Auth = { ok: boolean; expiresAt: string | null; hoursLeft: number | null; refresh: boolean };

/** Reads `dd-cli auth status` text. */
export function parseAuth(text: string, now = Date.now()): Auth {
  const exp = text.match(/Expires at:\s*(\S+)/)?.[1] ?? null;
  const expired = /Expired:\s*yes/i.test(text);
  const refresh = /Refresh token:\s*yes/i.test(text);
  const t = exp ? Date.parse(exp) : NaN;
  const hoursLeft = Number.isFinite(t) ? Math.round((t - now) / 36e5) : null;
  return { ok: !expired && hoursLeft !== null && hoursLeft > 0, expiresAt: exp, hoursLeft, refresh };
}

function run(args: string[]) {
  const r = spawnSync(CLI, args, { encoding: "utf8", timeout: 60_000 });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

async function main() {
  const read = run(["--json-output", "cart", "list", "--intent", INTENT]);
  const auth = parseAuth(run(["auth", "status"]).out);
  const lapsed = read.code === 3 || !auth.ok;
  const { writeEvent } = await import("../../../LIFEOS/REPLAY/lib/event.ts");
  const r = writeEvent({
    source: "order-auth", kind: "life", severity: lapsed ? "high" : auth.hoursLeft !== null && auth.hoursLeft < 24 && !auth.refresh ? "low" : "info",
    privacy_class: "personal", ts: new Date().toISOString(), dedup_key: `order-auth:${lapsed ? "lapsed" : "ok"}:${new Date().toISOString().slice(0, 10)}`,
    title: lapsed ? "DoorDash sign-in lapsed" : "DoorDash sign-in current",
    summary: lapsed ? `DoorDash sign-in lapsed, so food orders are paused. ${getDAName()} will ask you for one sign-in link.` : `DoorDash sign-in good until ${auth.expiresAt}.`,
    meta: { hoursLeft: auth.hoursLeft, refresh: auth.refresh, readExit: read.code },
  } as any);
  console.log(JSON.stringify({ lapsed, ...auth, readExit: read.code, recorded: r.ok }));
  process.exit(lapsed ? 1 : 0);
}

if (import.meta.main) await main();
