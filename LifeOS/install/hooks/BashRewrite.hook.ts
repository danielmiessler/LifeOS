#!/usr/bin/env bun
/**
 * @version 1.2.0.2
 * BashRewrite.hook.ts — PreToolUse(Bash) command hook: every Bash rewrite LifeOS makes, the yield to background priority while the Mac is busy, and the rg/fd refusal (FUNCTIONHOOKS ISA ISC-281, F19).
 *
 * Auto mode reviews a call on the server and refuses one whose input a function hook (the LifeOSHooks plugin)
 * changed after that review; a retry then drops the change and runs the command as first written. A settings
 * command hook's change runs without that refusal (probe 2026-12-09), so the rewrites live here:
 *   - ISC-212 rm guard: `rm $S/…` → `rm "${S:?}"/…`, so an empty variable fails instead of deleting from `/`.
 *   - ISC-34 / ISC-252 rtk: git and gh status calls through rtk when rtk is on PATH; a Code Mode script's call
 *     (tool_use_id `repl_…`) keeps its command because the script parses the raw output, while the screenshot
 *     redirect (a privacy guard) still applies.
 *   - ISC-1520 yield: while the shared machine reading is busy or over, the call's own shell moves itself to macOS
 *     background priority first (`taskpolicy -b -p $$`, silent), so it and every child it starts yield the CPU to
 *     the principal's apps. Nothing is capped or cut (ISC-1526); the command runs whole, at lower priority.
 *   - ISC-1528 heavy route: while busy, one plain test, build or scan command in a non-private git checkout goes
 *     through `MachineLoad.ts heavy`, which runs it on a Fleet machine (Fleet ISA F30) and streams the result back
 *     (hooks/lib/heavy-route-core.ts).
 *   - ISC-1523 / ISC-1524 fast scanners: a recursive grep or a tree-walking find is refused, and the reason names the
 *     whole command with rg / fd in its place (hooks/lib/fast-scan-core.ts). Refused, not rewritten: the flags are
 *     not 1:1.
 *   - Gateway sessions (ANTHROPIC_BASE_URL not api.anthropic.com): no rewrite at all, because a changed input voids auto
 *     mode's server verdict and the fallback classifier is refused by the gateway; the rm guard becomes a refusal (onGateway).
 * Fail-open: any error leaves the command as written. Prints nothing when nothing changed.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { defaultClaudeDir, systemTreeDir } from "../LIFEOS/TOOLS/Paths";
import { dirname, isAbsolute, join } from "node:path";
import { overLimit, readMachine, type MachineState } from "../LIFEOS/WORKFLOWS/engine/admission";
import { rewriteCommand } from "./lib/context-reduction-core";
import { slowScanRefusal } from "./lib/fast-scan-core";
import { heavyRoute, splitCd } from "./lib/heavy-route-core";
import { guardRmVars } from "./lib/rm-guard-core";

const RTK_REWRITE = /^(?:[A-Za-z_][A-Za-z0-9_]*=[^ ]* +)*rtk /;

/** Moves the call's shell (and so every child) to darwin background priority; prints nothing, and `|| :` keeps a failing taskpolicy from stopping an errexit shell or leaving `$?` non-zero (Sol audit 2026-12-12). */
export const YIELD_PREFIX = "/usr/sbin/taskpolicy -b -p $$ >/dev/null 2>&1 || :; ";

/** The command as it should run, or null when nothing changes. `busy`: the Mac is busy or over (ISC-1520). */
export function rewriteBash(command: string, toolUseId: string, rtkOnPath: boolean, busy = false): string | null {
  let out = command;
  const rm = guardRmVars(out);
  if (rm) out = rm;
  if (rtkOnPath) {
    const rw = rewriteCommand(out);
    if (rw && !(toolUseId.startsWith("repl_") && RTK_REWRITE.test(rw))) out = rw;
  }
  if (busy && out.trim() && !out.startsWith(YIELD_PREFIX)) out = YIELD_PREFIX + out;
  return out === command ? null : out;
}

/**
 * Whether this session talks to Claude through an LLM gateway or proxy (ANTHROPIC_BASE_URL set to any host but
 * api.anthropic.com). There, auto mode's server review judges the call as first written; a changed input voids that
 * verdict and Claude Code falls back to its own classifier request, which many gateways refuse (403 on
 * claude-sonnet-5, 400 on the redact-thinking beta), so every reviewed Bash call is blocked (reproduced
 * 2026-12-17). Unparseable values count as a gateway: the safe side is not rewriting.
 */
export function onGateway(env: Record<string, string | undefined> = process.env): boolean {
  const base = env.ANTHROPIC_BASE_URL?.trim();
  if (!base) return false;
  try { return new URL(base).hostname !== "api.anthropic.com"; } catch { return true; }
}

/**
 * The hook's output for one call on a gateway, where it must never change the command (see onGateway). Speed-only
 * rewrites (yield prefix, rtk, Fleet route) are dropped. The rm guard is a safety rewrite, so it becomes a refusal that
 * names the guarded command; the model reruns that form and auto mode reviews it as written. Null: run as written.
 */
export function gatewayDecision(command: string): { permissionDecision: "deny"; permissionDecisionReason: string } | null {
  const guarded = guardRmVars(command);
  if (!guarded || guarded === command) return null;
  return { permissionDecision: "deny", permissionDecisionReason: `An unguarded variable in an rm path could delete from /. Run it in this form instead, exactly: ${guarded}` };
}

/**
 * Busy or over by the one shared reading MachineLoad.ts reads: the same test as `loadReading(m) !== null` (over its limit,
 * or busy), made on admission.ts directly because importing MachineLoad.ts pulls in the Fleet lease chain and adds about
 * 34 ms to every Bash call (ISC-1522). False with room, with no fresh reading, off macOS and on any error. A test may
 * hand in the reading through LIFEOS_MACHINE_LOAD_TEST_STATE, honoured only under NODE_ENV=test.
 */
export function machineBusy(env: Record<string, string | undefined> = process.env, read: () => MachineState = readMachine): boolean {
  try {
    if (process.platform !== "darwin") return false;
    const injected = env.NODE_ENV === "test" && env.LIFEOS_MACHINE_LOAD_TEST_STATE ? JSON.parse(env.LIFEOS_MACHINE_LOAD_TEST_STATE) as MachineState : null;
    const m = injected ?? read();
    return typeof m === "object" && m !== null && (overLimit(m) !== null || m.state === "busy");
  } catch {
    return false;
  }
}

const MACHINE_LOAD = join(import.meta.dir, "..", "LIFEOS", "TOOLS", "MachineLoad.ts");

/**
 * The Fleet route for one call, whatever the load (ISC-1528, ISC-1529, ISC-1544, ISC-1546): a plain heavy command in a public checkout, a plain
 * bun test in the system tree, or either behind one `cd <dir> &&`, judged from that folder. Null leaves it as written.
 */
export function routeHeavy(command: string, cwd: string, machineLoad = MACHINE_LOAD): string | null {
  // Text first: only a command that could route costs a look at the disk (ISC-1546).
  const at = (dir: string, cmd: string) => heavyRoute(cmd, true, true, machineLoad) === null ? null
    : heavyRoute(cmd, true, publicCheckout(dir), machineLoad) ?? heavyRoute(cmd, true, systemCheckout(dir), machineLoad, true);
  const direct = at(cwd, command);
  if (direct) return direct;
  const cd = splitCd(command);
  if (!cd) return null;
  const inner = at(isAbsolute(cd.dir) ? cd.dir : join(cwd, cd.dir), cd.rest);
  return inner ? `cd ${cd.raw} && ${inner}` : null;
}

/**
 * Whether `cwd` sits in a git checkout that is not a private LifeOS tree (ISC-1528). Only stats, walking up to the
 * first `.git`; false on any error, so the call is left as written.
 */
export function publicCheckout(cwd: string, privateRoots: string[] = [defaultClaudeDir(homedir()), systemTreeDir(), join(homedir(), ".config", "LIFEOS")]): boolean {
  try {
    const real = realpathSync(cwd);
    const roots = privateRoots.flatMap((p) => { try { return [realpathSync(p)]; } catch { return []; } });
    if (roots.some((r) => real === r || real.startsWith(r + "/"))) return false;
    for (let d = real; ; d = dirname(d)) {
      if (existsSync(join(d, ".git"))) return true;
      if (dirname(d) === d) return false;
    }
  } catch {
    return false;
  }
}

/**
 * Whether `cwd` sits in the LifeOS system tree and outside the USER tree and every link into it (ISC-1529): the one
 * private tree whose `bun test` may leave (Fleet ISA ISC-1506). Only stats; false on any error.
 */
export function systemCheckout(cwd: string, system: string = systemTreeDir(), userRoots: string[] = [join(homedir(), ".config", "LIFEOS"), join(system, "LIFEOS", "USER"), join(system, "LIFEOS", "MEMORY")]): boolean {
  try {
    const real = realpathSync(cwd), sys = realpathSync(system);
    if (!(real === sys || real.startsWith(sys + "/"))) return false;
    const users = userRoots.flatMap((p) => { try { return [realpathSync(p)]; } catch { return []; } });
    return !users.some((u) => real === u || real.startsWith(u + "/"));
  } catch {
    return false;
  }
}

/** Whether a find start path names one existing file (so the find walks no tree); unknown forms count as not a file. */
function isFileFrom(cwd: string): (path: string) => boolean {
  return (p) => {
    const path = p.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, homedir());
    if (/[$*?[`]/.test(path)) return false;
    try { return statSync(isAbsolute(path) ? path : join(cwd, path)).isFile(); } catch { return false; }
  };
}

if (import.meta.main) {
  try {
    const input = JSON.parse(await Bun.stdin.text()) as { tool_name?: string; tool_use_id?: string; cwd?: string; tool_input?: Record<string, unknown> };
    const command = input.tool_input?.command;
    if (input.tool_name === "Bash" && typeof command === "string") {
      const refusal = slowScanRefusal(command, isFileFrom(typeof input.cwd === "string" ? input.cwd : process.cwd()));
      if (refusal) {
        process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: refusal } }));
      } else if (onGateway()) {
        const decision = gatewayDecision(command);
        if (decision) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...decision } }));
      } else {
        const busy = machineBusy();
        const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
        // Fleet first, whatever the load (ISC-1546): the route no longer waits for a busy reading; only the yield prefix does.
        const routed = routeHeavy(command, cwd);
        const next = rewriteBash(routed ?? command, String(input.tool_use_id ?? ""), Bun.which("rtk") !== null, busy) ?? routed;
        if (next !== null) {
          process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { ...input.tool_input, command: next } } }));
        }
      }
    }
  } catch { /* fail-open: the command runs as written */ }
}
