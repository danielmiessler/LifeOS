/**
 * @version 1.0.1.0
 * The Seatbelt profiles and the environment an Antigravity (agy) or Gemini worker runs under, in a module that loads no
 * secret (Router R366). GeminiProgress.ts loads `.env` for its API-key path, so a caller that only needs to launch agy
 * inside the sandbox (lib/AgyCall.ts through GeminiProgress, the status line's quota ask directly) imports from here
 * and its own process never gains a secret. Moved from GeminiProgress.ts unchanged, 2026-11-25.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { credentialReadDenies, lifeosCredentialReadDenies } from "./Sandbox";

function denyCredentials(creds: ReturnType<typeof credentialReadDenies>): string {
  const q = (p: string) => { if (/["\\\n]/.test(p)) throw new Error(`unsafe path for a Seatbelt profile: ${p}`); return `"${p}"`; };
  return ["(deny file-read* file-write*", ...creds.subpath.map((p) => `    (subpath ${q(p)})`), ...creds.literal.map((p) => `    (literal ${q(p)})`), ")"].join("\n");
}

/** Our Seatbelt profile with the real home and Sandbox.ts's credential denies written in, ready for the scratch home's .gemini dir. */
export function workerProfile(realHome: string = homedir()): string {
  const denies = denyCredentials(credentialReadDenies(realHome));
  return readFileSync(join(dirname(import.meta.path), "gemini-worker.sb"), "utf8").split("@HOME@").join(realHome).replace("@CREDENTIAL_DENIES@", () => denies);
}

/**
 * The Seatbelt policy for an agy run: the worker profile (every credential store unreadable, the real ~/.gemini and
 * Keychain included), then agy's own home readable and writable except its programs, plugins, hooks and settings,
 * which would run unconfined in a later session. The run's sign-in path is only a link to the pipe agy reads its sign-in
 * from once (lib/AgyHome.ts signedInLaunch); the shared file itself is unreadable here (Sandbox.ts lifeosCredentialReadDenies). The link is unwritable, and the folders that hold it and the settings cannot be renamed or
 * replaced (Router R423). Protect the containing directory too, since a process could otherwise move it
 * and bypass path-based write restrictions.
 * A read-only run (audit, ask) adds a last rule: nothing in the task directory is writable. Pure but for reading the
 * base profile.
 */
/** `disposable`: the home is a throwaway copy made for this one run (R367), so agy may write its own `bin` there; whatever it
 *  writes is deleted with the copy, and the shared workers' home keeps the R351 deny. */
export function agyProfile(realHome: string, home: string, readOnly: boolean, disposable = false): string {
  const q = (p: string) => { if (/["\\\n]/.test(p)) throw new Error(`unsafe path for a Seatbelt profile: ${p}`); return `"${p}"`; };
  const cli = `${home}/.gemini/antigravity-cli`, cfg = `${home}/.gemini/config`;
  return [
    workerProfile(realHome),
    ";; ---- agy worker home ----",
    `(allow file-read* file-write* (subpath ${q(home)}))`,
    ...(disposable ? [
      ";; A throwaway home's run opens a terminal per shell command (R367). It reaches only terminals it opened itself:",
      ";; every other /dev/ttysN, which the worker profile leaves open, is denied first, then the run's own are allowed back.",
      "(allow pseudo-tty)",
      '(allow file-read* file-write* file-ioctl (literal "/dev/ptmx"))',
      '(deny file-read* file-write* file-ioctl (regex #"^/dev/ttys[0-9]+$"))',
      '(allow file-read* file-write* file-ioctl (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty")))',
    ] : []),
    "(deny file-write*",
    ...[...(disposable ? [] : [`${cli}/bin`]), `${cli}/plugins`, `${cli}/builtin`, `${cli}/updater`, `${cfg}/plugins`, `${cfg}/node_modules`, `${cfg}/sidecars`].map((p) => `    (subpath ${q(p)})`),
    ...[`${cli}/settings.json`, `${cfg}/hooks.json`, `${cfg}/mcp_config.json`, `${cli}/antigravity-oauth-token`, `${home}/.gemini`, cli, cfg].map((p) => `    (literal ${q(p)})`),
    ")",
    denyCredentials(lifeosCredentialReadDenies(realHome)),
    ...(readOnly ? [";; Read-only run: a shell to read with, and nothing in the task directory can be written.", '(deny file-write* (subpath (param "TARGET_DIR")))'] : []),
    "",
  ].join("\n");
}

/** The agy child's environment: HOME is the workers' home, and nothing but the basics. Pure. */
export function agyEnv(home: string, tmp: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = { HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, NO_COLOR: "1", TERM: "dumb" };
  for (const k of ["PATH", "USER", "LOGNAME", "SHELL", "LANG", "LIFEOS_PARENT_RUN_ID"]) if (env[k]) out[k] = env[k] as string;
  return out;
}

/** The per-user cache directory for Seatbelt CACHE_DIR. If getconf cannot resolve
 *  DARWIN_USER_CACHE_DIR, use the C/ directory beside DARWIN_USER_TEMP_DIR. Here, in the module that loads no secret, so
 *  every agy launcher shares it (moved from GeminiProgress.ts 2026-12-09, Harness model usage ISA). */
export function darwinUserCacheDir(): string {
  const conf = (name: string) => execFileSync("/usr/bin/getconf", [name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try { return realpathSync(conf("DARWIN_USER_CACHE_DIR")); }
  catch { return realpathSync(join(dirname(conf("DARWIN_USER_TEMP_DIR").replace(/\/+$/, "")), "C")); }
}
