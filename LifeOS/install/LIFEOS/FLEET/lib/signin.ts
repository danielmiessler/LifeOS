/**
 * fleet signin: a machine's own Claude token, minted on that machine and written there (Fleet ISA F16, ISC-122..124).
 * The token is read off the setup-token screen by a script on the machine, so it never crosses SSH or reaches the
 * coordinator's output (ISC-16). The consent click is the principal's; this only starts the mint and finishes it.
 * `fleet account add claude` runs the same two scripts on the Mac itself, with the key store as the finish's sink.
 */
import { FLEET_PATH, TOKEN_FILE } from "./probe";
import { runOn, transportFor } from "./roster";
import type { Machine } from "./types";
import { signInPath } from "./accounts";

const q = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";
const viaSh = (script: string) => "/bin/sh -c " + q(script);
const DIR = '"$HOME/.config/fleet/signin"';
const SESSION = "fleet-signin";

/** Starts setup-token in a detached screen, logging to a private folder only until the link is up: the log is then
 *  turned off and removed, before any code is typed, so the token that follows the code is never logged. */
export function startScript(): string {
  return [
    "set -u",
    "d=" + DIR + "; mkdir -p \"$d\" && chmod 700 \"$d\" && cd \"$d\" || exit 1",
    "screen -S " + SESSION + " -X quit >/dev/null 2>&1; rm -f screenlog.0",
    "PATH=" + FLEET_PATH + "; export PATH",
    "screen -dmS " + SESSION + " -L sh -c 'claude setup-token; sleep 900'",
    "i=0; while [ $i -lt 45 ]; do grep -q 'aste code' screenlog.0 2>/dev/null && break; sleep 1; i=$((i+1)); done",
    "cat screenlog.0 2>/dev/null",
    "screen -S " + SESSION + " -p 0 -X log off >/dev/null 2>&1; rm -f screenlog.0",
  ].join("\n");
}

/** The link setup-token printed, with the terminal's wrapping and cursor codes taken out (ISC-122). */
export function signinUrl(log: string): string | null {
  const plain = log.replace(/\x1b\[[0-9;?<>=]*[A-Za-z]/g, "").replace(/\x1b\][^\x07]*\x07/g, "").replace(/\r/g, "");
  // The screen redraws, so the last "https://" can be a fragment (claude.ai/oauth/authorize?<tail>, no client_id): take the longest complete link.
  let best: string | null = null;
  for (let at = plain.indexOf("https://"); at >= 0; at = plain.indexOf("https://", at + 1)) {
    const end = plain.indexOf("\n\n", at);
    let url = plain.slice(at, end < 0 ? undefined : end).replace(/\s+/g, "");
    const next = url.indexOf("https://", 8);
    if (next > 0) url = url.slice(0, next);
    if (/oauth\/authorize\?/.test(url) && (!best || url.length > best.length)) best = url;
  }
  return best;
}

export const CODE = /^[A-Za-z0-9_#-]{20,300}$/;

/** Where a finished mint goes instead of a token file: piped into `Secrets.ts set <key>` (stdin, never argv). */
export type KeyStore = { bun: string; secrets: string; key: string };

/** Types the code into the waiting setup-token, reads the token off the screen into a shell variable, writes it 0600
 *  (or pipes it into the key store), and proves it with one claude -p. Prints only status words, never the token.
 *  The screen is read through a pipe (`hardcopy` into a FIFO), never a log: no file anywhere holds
 *  the token, so a run killed at any point leaves none behind. */
export function finishScript(code: string, account = "default", store?: KeyStore): string {
  const file = account === "default" ? TOKEN_FILE : `"${signInPath("claude", account)}"`;
  // An empty code: the browser on this machine already sent it back to setup-token's local callback, so nothing is typed.
  if (code !== "" && !CODE.test(code)) throw new Error("the sign-in code has characters a setup-token code never has");
  if (store && !/^[A-Z][A-Z0-9_]*$/.test(store.key)) throw new Error("the key store name is not an env key name");
  const keep = store
    ? ["printf %s \"$t\" | " + q(store.bun) + " --no-env-file " + q(store.secrets) + " set " + store.key + " >/dev/null 2>&1 || { echo 'token=unstored'; exit 1; }",
      "echo \"token=stored len=$n\"", "cd \"$(mktemp -d)\" || exit 1",
      "r=$(CLAUDE_CODE_OAUTH_TOKEN=\"$t\" claude -p 'Reply with exactly: FLEET-OK' 2>&1 | tail -1 | sed -E 's/sk-ant-[A-Za-z0-9_-]+/[REDACTED]/g'); unset t"]
    : ["f=" + file + "; umask 077; mkdir -p \"$(dirname \"$f\")\" && printf %s \"$t\" > \"$f.tmp\" && chmod 600 \"$f.tmp\" && mv \"$f.tmp\" \"$f\" || { echo 'token=unwritten'; exit 1; }",
      "unset t; echo \"token=saved len=$n\"", "cd \"$(mktemp -d)\" || exit 1",
      "r=$(CLAUDE_CODE_OAUTH_TOKEN=\"$(cat \"$f\")\" claude -p 'Reply with exactly: FLEET-OK' 2>&1 | tail -1 | sed -E 's/sk-ant-[A-Za-z0-9_-]+/[REDACTED]/g')"];
  return [
    "set -u",
    "d=" + DIR + "; cd \"$d\" 2>/dev/null || { echo 'signin=none'; exit 1; }",
    "PATH=" + FLEET_PATH + "; export PATH",
    // No log from here on, whatever an earlier start left: a waiting session answers, and none means no sign-in to finish.
    "screen -S " + SESSION + " -p 0 -X log off >/dev/null 2>&1 || { rm -f screenlog.0; echo 'signin=none'; exit 1; }",
    "rm -f screenlog.0",
    "c=$(mktemp -d) || exit 1; trap 'rm -rf \"$c\"' EXIT; mkfifo -m 600 \"$c/screen\" || exit 1",
    // One read of the screen: screen writes it into the pipe and cat hands it on; a write that never comes ends in 5 s.
    "grab() { cat \"$c/screen\" & k=$!; (sleep 5; kill $k 2>/dev/null) >/dev/null 2>&1 & w=$!; screen -S " + SESSION + " -p 0 -X hardcopy -h \"$c/screen\" >/dev/null 2>&1 || kill $k 2>/dev/null; wait $k 2>/dev/null; kill $w 2>/dev/null; }",
    "CR=$(printf '\\r'); E=$(printf '\\033')",
    ...(code ? ["screen -S " + SESSION + " -p 0 -X stuff " + q(code) + "; sleep 1; screen -S " + SESSION + " -p 0 -X stuff \"$CR\""] : []),
    "s=''; i=0; while [ $i -lt 45 ]; do s=$(grab); case \"$s\" in *successfully*) break;; esac; sleep 1; i=$((i+1)); done",
    "t=$(printf %s \"$s\" | tr -d '\\r\\n' | sed -E \"s/$E\\[[0-9;?<>=]*[A-Za-z]//g; s/$E\\][^$(printf '\\007')]*$(printf '\\007')//g\" | sed -E 's/.*(sk-ant-.*)Store.*/\\1/' | tr -d ' \\t' | grep -oE '^sk-ant-[A-Za-z0-9_-]+$' | head -1); s=''",
    "screen -S " + SESSION + " -X quit >/dev/null 2>&1",
    "case \"$t\" in sk-ant-oat01-*) ;; *) echo 'token=missing'; exit 1;; esac",
    "n=${#t}; if [ \"$n\" -lt 100 ] || [ \"$n\" -gt 120 ]; then echo \"token=partial len=$n\"; exit 1; fi",
    ...keep,
    "case \"$r\" in *FLEET-OK*) echo 'test=ok';; *) echo \"test=failed $r\"; exit 1;; esac",
  ].join("\n");
}

export async function signinStart(m: Machine, timeoutMs = 90_000) {
  const r = await runOn(transportFor(m), m, viaSh(startScript()), timeoutMs);
  return { ...r, url: signinUrl(r.out) };
}

export async function signinFinish(m: Machine, code: string, timeoutMs = 3 * 60_000, account = "default") {
  const r = await runOn(transportFor(m), m, viaSh(finishScript(code, account)), timeoutMs);
  const out = (r.out + r.err).replace(/sk-ant-[A-Za-z0-9_-]+/g, "[REDACTED]");
  return { code: r.code, out, ok: r.code === 0 && /test=ok/.test(out) };
}
