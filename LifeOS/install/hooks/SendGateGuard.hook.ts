#!/usr/bin/env bun
/**
 * @version 1.0.0
 * SendGateGuard — PreToolUse, matcher Bash|Write|Edit|MultiEdit|NotebookEdit.
 *
 * The send gate's deterrent half (SendGate.ts "PreToolUse deny rule"): the agent never touches the SendGate state dir,
 * never asks the keyring for the mint key, and never reads or writes the prompt-origin evidence that tells the grant hook
 * the principal typed a prompt. A text guard is a deterrent, not a boundary (uid is the boundary; the HMAC on grants and
 * the mint log are what cover a script this cannot read). Unparseable input exits 0 silently. A check that throws denies.
 */
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { existsSync, realpathSync } from "node:fs";
import { touchesMintAuthority, touchesSendGateState } from "../LIFEOS/TOOLS/lib/SendGate";
import { originPath } from "./lib/prompt-origin";

const NAME = "SendGateGuard";
const FILE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

export type Checks = {
  state: (args: { paths?: string[]; command?: string }) => boolean;
  mint: (command: string) => boolean;
  origin: (path: string) => boolean;
};

/** True when the path (home-expanded, dot-segments and symlinks resolved through its deepest existing parent) is inside the prompt-origin dir. */
function insidePromptOrigin(p: string): boolean {
  const home = homedir();
  const expanded = p.replace(/^~(?=\/|$)/, home).replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, home);
  const real = (x: string): string => { try { return realpathSync(x); } catch { return resolve(x); } };
  let cur = resolve(expanded);
  const tail: string[] = [];
  while (!existsSync(cur) && dirname(cur) !== cur) { tail.unshift(basename(cur)); cur = dirname(cur); }
  const target = join(real(cur), ...tail).toLowerCase();
  const root = real(dirname(originPath("x"))).toLowerCase();
  return target === root || target.startsWith(root + sep);
}

const defaults: Checks = { state: touchesSendGateState, mint: touchesMintAuthority, origin: insidePromptOrigin };

const deny = (why: string): string => `${NAME}: ${why}`;

/** The deny reason for this tool call, or null to let it through. A throwing check is a deny. */
export function guard(input: Record<string, unknown>, checks: Checks = defaults): string | null {
  const tool = input.tool_name;
  const args = (input.tool_input ?? {}) as Record<string, unknown>;
  try {
    if (tool === "Bash") {
      const command = args.command;
      if (typeof command !== "string" || !command) return null;
      if (checks.state({ command }) || checks.mint(command)) return deny("this command reaches the send gate's state, its mint key or the prompt-origin evidence, which only the principal's own prompt may use");
      return null;
    }
    if (typeof tool === "string" && FILE_TOOLS.has(tool)) {
      const path = typeof args.file_path === "string" ? args.file_path : typeof args.notebook_path === "string" ? args.notebook_path : "";
      if (!path) return null;
      if (checks.state({ paths: [path] }) || checks.origin(path)) return deny("this path is inside the send gate's state or the prompt-origin evidence, which only the principal's own prompt may write");
    }
    return null;
  } catch (e) {
    return deny(`a check errored (${e instanceof Error ? e.name : "error"}), so the call is denied`);
  }
}

if (import.meta.main) {
  let input: unknown = null;
  try { input = JSON.parse(await Bun.stdin.text()); } catch { /* unparseable: allow silently */ }
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const why = guard(input as Record<string, unknown>);
    if (why) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: why } }));
  }
}
