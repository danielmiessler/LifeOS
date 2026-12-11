/**
 * fleet signin: a machine's own Claude token, minted on that machine and written there (Fleet ISA F16, ISC-122..124).
 * The token is read off the setup-token screen by a script on the machine, so it never crosses SSH or reaches the
 * coordinator's output (ISC-16). The consent click is the principal's; this only starts the mint and finishes it.
 */
import { FLEET_PATH, TOKEN_FILE } from "./probe";
import { runOn, transportFor } from "./roster";
import type { Machine } from "./types";

const q = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";
const viaSh = (script: string) => "/bin/sh -c " + q(script);
const DIR = '"$HOME/.config/fleet/signin"';
const SESSION = "fleet-signin";

/** Starts setup-token in a detached screen whose log lives in a private folder, and prints the log once the link is up. */
export function startScript(): string {
  return [
    "set -u",
    "d=" + DIR + "; mkdir -p \"$d\" && chmod 700 \"$d\" && cd \"$d\" || exit 1",
    "screen -S " + SESSION + " -X quit >/dev/null 2>&1; rm -f screenlog.0",
    "PATH=" + FLEET_PATH + "; export PATH",
    "screen -dmS " + SESSION + " -L sh -c 'claude setup-token; sleep 900'",
    "i=0; while [ $i -lt 45 ]; do grep -q 'aste code' screenlog.0 2>/dev/null && break; sleep 1; i=$((i+1)); done",
    "cat screenlog.0 2>/dev/null",
  ].join("\n");
}

/** The link setup-token printed, with the terminal's wrapping and cursor codes taken out (ISC-122). */
export function signinUrl(log: string): string | null {
  const plain = log.replace(/\x1b\[[0-9;?<>=]*[A-Za-z]/g, "").replace(/\x1b\][^\x07]*\x07/g, "").replace(/\r/g, "");
  const at = plain.lastIndexOf("https://");
  if (at < 0) return null;
  const end = plain.indexOf("\n\n", at);
  const url = plain.slice(at, end < 0 ? undefined : end).replace(/\s+/g, "");
  return /oauth\/authorize\?/.test(url) ? url : null;
}

export const CODE = /^[A-Za-z0-9_#-]{20,300}$/;

/** Types the code into the waiting setup-token, takes the token off its screen log on the machine, writes it 0600,
 *  and proves it with one claude -p. Prints only status words, never the token (ISC-123, ISC-124). */
export function finishScript(code: string): string {
  if (!CODE.test(code)) throw new Error("the sign-in code has characters a setup-token code never has");
  return [
    "set -u",
    "d=" + DIR + "; cd \"$d\" 2>/dev/null && [ -f screenlog.0 ] || { echo 'signin=none'; exit 1; }",
    "PATH=" + FLEET_PATH + "; export PATH",
    "CR=$(printf '\\r'); E=$(printf '\\033')",
    "screen -S " + SESSION + " -p 0 -X stuff " + q(code) + "; sleep 1; screen -S " + SESSION + " -p 0 -X stuff \"$CR\"",
    "i=0; while [ $i -lt 45 ]; do grep -q 'successfully' screenlog.0 2>/dev/null && break; sleep 1; i=$((i+1)); done",
    "t=$(tr -d '\\r\\n' < screenlog.0 | sed -E \"s/$E\\[[0-9;?<>=]*[A-Za-z]//g; s/$E\\][^$(printf '\\007')]*$(printf '\\007')//g\" | sed -E 's/.*(sk-ant-.*)Store.*/\\1/' | tr -d ' \\t' | grep -oE '^sk-ant-[A-Za-z0-9_-]+$' | head -1)",
    "screen -S " + SESSION + " -X quit >/dev/null 2>&1; rm -f screenlog.0",
    "case \"$t\" in sk-ant-oat01-*) ;; *) echo 'token=missing'; exit 1;; esac",
    "n=${#t}; if [ \"$n\" -lt 100 ] || [ \"$n\" -gt 120 ]; then echo \"token=partial len=$n\"; exit 1; fi",
    "f=" + TOKEN_FILE + "; umask 077; mkdir -p \"$(dirname \"$f\")\" && printf %s \"$t\" > \"$f.tmp\" && chmod 600 \"$f.tmp\" && mv \"$f.tmp\" \"$f\" || { echo 'token=unwritten'; exit 1; }",
    "unset t; echo \"token=saved len=$n\"",
    "cd \"$(mktemp -d)\" || exit 1",
    "r=$(CLAUDE_CODE_OAUTH_TOKEN=\"$(cat \"$f\")\" claude -p 'Reply with exactly: FLEET-OK' 2>&1 | tail -1 | sed -E 's/sk-ant-[A-Za-z0-9_-]+/[REDACTED]/g')",
    "case \"$r\" in *FLEET-OK*) echo 'test=ok';; *) echo \"test=failed $r\"; exit 1;; esac",
  ].join("\n");
}

export async function signinStart(m: Machine, timeoutMs = 90_000) {
  const r = await runOn(transportFor(m), m, viaSh(startScript()), timeoutMs);
  return { ...r, url: signinUrl(r.out) };
}

export async function signinFinish(m: Machine, code: string, timeoutMs = 3 * 60_000) {
  const r = await runOn(transportFor(m), m, viaSh(finishScript(code)), timeoutMs);
  const out = (r.out + r.err).replace(/sk-ant-[A-Za-z0-9_-]+/g, "[REDACTED]");
  return { code: r.code, out, ok: r.code === 0 && /test=ok/.test(out) };
}
