#!/usr/bin/env bun
/**
 * @version 1.0.1.0
 * InstallMessagesSync.ts - Compile the Messages reader, materialize com.lifeos.messages.plist.template, bootstrap it.
 *
 *   bun ~/.claude/LIFEOS/TOOLS/InstallMessagesSync.ts             # build + install
 *   bun ~/.claude/LIFEOS/TOOLS/InstallMessagesSync.ts --uninstall # remove
 *   bun ~/.claude/LIFEOS/TOOLS/InstallMessagesSync.ts --status    # check
 *
 * Full Disk Access is granted by hand, once, to the compiled binary alone.
 * An ad-hoc signature pins that grant to the binary's hash, so a rebuild voids
 * it. When a code-signing certificate is in the keychain the binary is signed
 * with it instead: the grant then follows the identifier and certificate and
 * survives rebuilds. An install that finds the binary keeps it unless --rebuild. A rebuild never writes over
 * the live binary until the new one is signed with the same designated requirement, and after a rebuild the
 * installer runs the reader through launchd once and reports whether it can read Messages.
 */

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { durableClaudeDir, lifeosPath } from "./Paths";
import { installVerb } from "./lib/InstallVerb";
import { rebuildReader } from "./Messages/ReaderRebuild";

const HOME = homedir();
const LABEL = "com.lifeos.messages";
const TEMPLATE = lifeosPath("TOOLS", `${LABEL}.plist.template`);
const TARGET = join(HOME, "Library", "LaunchAgents", `${LABEL}.plist`);
const BIN = join(HOME, ".local", "bin", "lifeos-messages");
const SOURCE = lifeosPath("TOOLS", "Messages", "MessagesSync.ts");

async function sh(cmd: string[]): Promise<{ exit: number; out: string }> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
  return { exit: await proc.exited, out };
}

const uid = (await sh(["id", "-u"])).out.trim();
const domain = `gui/${uid}`;

installVerb(process.argv, "InstallMessagesSync", { verbs: ["--rebuild"] });
if (process.argv.includes("--status")) {
  const listed = await sh(["launchctl", "print", `${domain}/${LABEL}`]);
  console.log(existsSync(TARGET) ? `plist: ${TARGET}` : "plist: not installed");
  console.log(existsSync(BIN) ? `binary: ${BIN}` : "binary: not built");
  console.log(listed.exit === 0 ? "launchd: loaded" : "launchd: not loaded");
  process.exit(0);
}

if (process.argv.includes("--uninstall")) {
  await sh(["launchctl", "bootout", domain, TARGET]);
  if (existsSync(TARGET)) unlinkSync(TARGET);
  console.log(`Uninstalled ${LABEL} (binary kept at ${BIN}; delete it and its Full Disk Access entry by hand)`);
  process.exit(0);
}

let rebuilt = false;
if (!existsSync(BIN) || process.argv.includes("--rebuild")) {
  mkdirSync(dirname(BIN), { recursive: true });
  // Compile beside the live binary, sign with the certificate it carries, prove the designated requirement
  // matches, then rename over it: a failure anywhere leaves the working reader untouched (People ISA F16).
  const r = await rebuildReader({ sh, bunPath: process.execPath, source: SOURCE, bin: BIN, label: LABEL });
  if (!r.ok) { console.error(r.error); process.exit(1); }
  rebuilt = true;
  console.log(r.adhoc
    ? `Built ${BIN}, signed ad hoc: (re)grant Full Disk Access to it after every rebuild.`
    : `Built ${BIN}, signed with certificate ${r.identity.slice(0, 8)}: grant Full Disk Access once and later rebuilds keep it.`);
}

// The root is the durable one, never a session's slot home: the job outlives the session (Workflows ISC-605).
const plist = readFileSync(TEMPLATE, "utf8").replaceAll("{{BIN}}", BIN).replaceAll("{{CLAUDE_DIR}}", durableClaudeDir()).replaceAll("{{HOME}}", HOME);
const unfilled = plist.match(/\{\{[A-Z_]+\}\}/);
if (unfilled) { console.error(`template placeholder ${unfilled[0]} left unfilled in ${TEMPLATE}`); process.exit(1); }
mkdirSync(dirname(TARGET), { recursive: true });
writeFileSync(TARGET, plist);
await sh(["launchctl", "bootout", domain, TARGET]); // idempotent reinstall
const boot = await sh(["launchctl", "bootstrap", domain, TARGET]);
if (boot.exit !== 0) { console.error(`bootstrap failed: ${boot.out}`); process.exit(1); }
console.log(`Installed ${LABEL} (schedule-less; the messages workflow starts it every 5 min) → ${TARGET}`);
console.log(`Full Disk Access: System Settings → Privacy & Security → Full Disk Access → + → ${BIN}`);

// After a rebuild, prove the outcome: launchd's reader (whose grant is the one that counts) can read Messages.
if (rebuilt) {
  const log = lifeosPath("MEMORY", "OBSERVABILITY", "messages-reader.jsonl");
  const since = new Date().toISOString();
  await sh(["launchctl", "kickstart", `${domain}/${LABEL}`]);
  let status: string | undefined;
  for (let i = 0; i < 20 && !status; i++) {
    await Bun.sleep(1500);
    const last = existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n").pop() : undefined;
    const row = last ? (JSON.parse(last) as { ts: string; status: string }) : undefined;
    if (row && row.ts > since) status = row.status;
  }
  if (status === "ok" || status === "initialized") console.log(`Reader check: ${status}, it reads Messages.`);
  else { console.error(`Reader check: ${status ?? "no run within 30 s"}. Full Disk Access does not apply to this binary: toggle it off and on for ${BIN}.`); process.exit(1); }
}
