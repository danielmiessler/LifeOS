/**
 * @version 1.0.1.0
 * Where the Antigravity CLI lives and which home the LifeOS workers run it in. One place for both, read by the Neon
 * workers (GeminiProgress.ts), every plan call (AgyCall.ts) and the status line's plan row (AntigravityQuota.ts), so
 * the row shows the account the work actually spends. It also reports a sign-in the plan stops accepting (Router R424).
 */
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { invariant } from "../Invariant";

/** The workers' own Antigravity home, signed in once to the plan's account. */
export const agyHome = (env: Record<string, string | undefined> = process.env, home: string = homedir()): string => env.LIFEOS_AGY_HOME || join(home, ".cache", "lifeos-agy-home");

/** The agy binary: PATH first, then the installer's ~/.local/bin; null when it is not installed. */
export function agyBin(): string | null {
  const onPath = typeof Bun !== "undefined" ? Bun.which("agy") : null;
  if (onPath) return onPath;
  const local = join(homedir(), ".local", "bin", "agy");
  return existsSync(local) ? local : null;
}

// ---- one throwaway home per worker run (Router R367, 2026-11-27) ----
// The CLI writes a helper script into antigravity-cli/bin on every run, and R351 keeps that folder unwritable in the
// shared home so a run cannot leave a program a later run executes. Each run instead gets a copy it may write to,
// deleted when the run ends. Nothing comes back from the copy, the sign-in token included: the host process never reads
// a file a sandboxed run could have swapped for a symlink, a FIFO or a huge file (Neon audit r367-audit, 2026-11-27).

const CLI = join(".gemini", "antigravity-cli");
/** What a run needs from the shared home: its settings, the built-ins and the config. The sign-in is never copied: a run
 *  reads it once from a pipe (signedInLaunch below). Nothing else is copied. */
const RUN_HOME_ENTRIES = [
  join(CLI, "installation_id"), join(CLI, "jetski_state.pbtxt"),
  join(CLI, "last_check.timestamp"), join(CLI, "settings.json"), join(CLI, "builtin"), join(CLI, "updater"), join(".gemini", "config"),
];
// ---- the sign-in reaches agy on a one-shot pipe, never as a file a run can read ----
// agy keeps its sign-in in the Keychain, which every worker profile denies, so it falls back to this file. A run's tools
// are agy's own children under the same Seatbelt policy, and outbound network is open (Seatbelt cannot allowlist hosts),
// so a file agy can read, a model-directed shell can read and send out. Instead the shared home's file is readable by no
// sandboxed process (lib/Sandbox.ts credentialReadDenies), a run's home holds only a link to /dev/fd/3, and the launcher
// below, outside the sandbox, feeds the file into a pipe on that descriptor. agy reads it once when it starts; any later
// read, by agy's tools or anyone else, finds the pipe already at its end.

const SIGN_IN = join(CLI, "antigravity-oauth-token");
/** The descriptor agy reads its sign-in from: a run home's sign-in path is a link to it. */
export const SIGN_IN_FD = 3;
/** The shared home's sign-in file, the one copy of the credential. */
export const signInFile = (persistent: string = agyHome()): string => join(persistent, SIGN_IN);
/** Runs as /bin/sh -c: $1 is the sign-in file, the rest the command. A regular file is piped in on fd 3 (anything else,
 *  a missing file included, gives agy an empty pipe and so a signed-out run); stdin passes through on fd 4. */
export const SIGN_IN_LAUNCHER = 'exec 4<&0; if [ -f "$1" ] && [ ! -L "$1" ]; then /bin/cat -- "$1"; fi | { exec 3<&0 0<&4 4<&-; shift; exec "$@"; }';

/** The command that runs `cmd args` (sandbox-exec around agy) with the sign-in on fd 3. Every value is an argument, none is spliced into the script. Pure. */
export function signedInLaunch(persistent: string, cmd: string, args: readonly string[]): { cmd: string; args: string[] } {
  return { cmd: "/bin/sh", args: ["-c", SIGN_IN_LAUNCHER, "agy-sign-in", signInFile(persistent), cmd, ...args] };
}

/** A run folder whose owner is gone and that is older than this was left by a killed run; the next run removes it. */
const STALE_MS = 10 * 60_000;

export const agyRunsRoot = (persistent: string): string => join(dirname(persistent), "lifeos-agy-runs");
const ownerFile = (run: string) => `${run}.pid`;

/** Copies regular files and folders only, never through a symlink; an entry that vanished mid-copy is skipped. */
function copyPlain(src: string, dst: string): void {
  let st;
  try { st = lstatSync(src); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return; throw e; }
  if (st.isDirectory()) {
    mkdirSync(dst, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(src)) copyPlain(join(src, name), join(dst, name));
  } else if (st.isFile()) {
    try { copyFileSync(src, dst, constants.COPYFILE_FICLONE); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  }
}

/** Removes a folder even when a run made parts of it unreadable; never follows a symlink. */
function removeTree(dir: string): void {
  const open = (p: string) => {
    let st; try { st = lstatSync(p); } catch { return; }
    if (!st.isDirectory()) return;
    try { chmodSync(p, 0o700); } catch { /* not ours to change */ }
    try { for (const n of readdirSync(p)) open(join(p, n)); } catch { /* removed under us */ }
  };
  open(dir);
  rmSync(dir, { recursive: true, force: true });
}
/**
 * Removes a run folder. It is renamed first: a run's sandbox allows writes by path, so under another name nothing the
 * run left behind can change the folder while it is walked, and no link can be swapped in between the check and the
 * chmod (measured 2026-12-03: writes from a sandboxed process stopped the moment its folder was renamed).
 */
function removeRun(dir: string): void {
  const dead = join(dirname(dir), `dead-${basename(dir)}-${randomBytes(4).toString("hex")}`);
  try { renameSync(dir, dead); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return; throw e; }
  removeTree(dead);
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };

/** Removes run folders whose owning process is gone, once they are older than STALE_MS. Owner files sit outside the run folders, where a run cannot write. */
export function sweepStale(root: string, now = Date.now()): void {
  for (const name of readdirSync(root)) {
    const p = join(root, name);
    // A folder renamed for removal by a process that died before finishing.
    if (/^dead-run-[A-Za-z0-9]+-[0-9a-f]{8}$/.test(name)) {
      try { if (now - lstatSync(p).birthtimeMs >= STALE_MS) { removeTree(p); rmSync(ownerFile(join(root, name.slice(5, -9))), { force: true }); } } catch { /* another run took it */ }
      continue;
    }
    if (!/^run-[A-Za-z0-9]+$/.test(name)) continue;
    try {
      const st = lstatSync(p);
      if (!st.isDirectory() || now - st.birthtimeMs < STALE_MS) continue;
      const pid = Number(readFileSync(ownerFile(p), "utf8").trim());
      if (Number.isSafeInteger(pid) && pid > 0 && alive(pid)) continue;
    } catch { /* no owner file: a run that died before it wrote one */ }
    try { removeRun(p); rmSync(ownerFile(p), { force: true }); } catch { /* another run took it */ }
  }
}

/** An empty folder for one run, owned by this process, under `root` (made 0700). The same stale sweep and owner file as a run home. */
export function makeRunDir(root: string, pid: number = process.pid): string {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  sweepStale(root);
  const run = mkdtempSync(join(root, "run-"));
  try { writeFileSync(ownerFile(run), String(pid), { mode: 0o600 }); }
  catch (e) { removeRun(run); rmSync(ownerFile(run), { force: true }); throw e; }
  return run;
}

// ---- a sign-in the plan stops accepting is said out loud (Router R424) ----
// No sandboxed run can write the sign-in or move the folders that hold it (lib/AgySandbox.ts, R423), so it changes only
// when someone signs in. When agy refuses a home that holds a sign-in, the plan has stopped accepting it and every
// Gemini call the plan serves stops from then on; the key is not used for it. Report the fallback once a day so the operator can restore sign-in.


/** How the runners name a plan run agy refused for want of a sign-in. GeminiProgress.ts builds its reason from this, so the two cannot drift. */
export const AGY_SIGNED_OUT = "the workers' Antigravity home is not signed in";

export type SignedOutReport = (why: string) => void;

/** The Vigil event for a sign-in the plan no longer accepts: one a day. Pure. */
export function signedOutEvent(why: string, now: Date = new Date()) {
  return {
    source: "router", ts: now.toISOString(), kind: "infra" as const, severity: "high" as const,
    title: "Gemini plan sign-in stopped working",
    summary: `The Gemini workers' Antigravity sign-in is no longer accepted (${why.slice(0, 160)}). Gemini work the plan serves stops until the plan is signed in again; the key is not used for it (Router R450).`,
    ref: "agy-sign-in", url: null, privacy_class: "personal" as const, dedup_key: `agy-sign-in:signed-out:${now.toISOString().slice(0, 10)}`,
  };
}

/** Sends the event through Replay, loaded only when there is one to send, so importing this module adds nothing (R366). A test run sends none. */
const sendSignedOut: SignedOutReport = (why) => {
  if (process.env.NODE_ENV === "test") return;
  try {
    const r = (require("../../REPLAY/lib/event") as typeof import("../../REPLAY/lib/event")).writeEventOnce(signedOutEvent(why));
    if (!r.ok) console.error(`AgyHome: the signed-out event was refused: ${r.refused}`);
  } catch (e) { console.error(`AgyHome: the signed-out event could not be written: ${String(e).slice(0, 200)}`); }
};

/**
 * Reports a plan run agy refused for want of a sign-in, when the home holds one: something that worked has stopped.
 * A home that was never signed in holds none and is left alone, and so is every other refusal.
 */
export function reportSignedOut(reason: string | null | undefined, persistent: string = agyHome(), report: SignedOutReport = sendSignedOut): void {
  if (!reason || !reason.startsWith(AGY_SIGNED_OUT)) return;
  // Only a file that is truly absent means "never signed in"; one that cannot be looked at is still a sign-in gone wrong.
  try { lstatSync(join(persistent, SIGN_IN)); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return; }
  report(reason);
}

/** A fresh copy of the workers' home for one run, owned by this process. Throws, leaving nothing behind, when it cannot be made. */
export function makeRunHome(persistent: string, root: string = agyRunsRoot(persistent), pid: number = process.pid): string {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  sweepStale(root);
  const run = mkdtempSync(join(root, "run-"));
  try {
    writeFileSync(ownerFile(run), String(pid), { mode: 0o600 });
    for (const rel of RUN_HOME_ENTRIES) {
      mkdirSync(dirname(join(run, rel)), { recursive: true, mode: 0o700 });
      copyPlain(join(persistent, rel), join(run, rel));
    }
    // The profile lets no run create or replace these two folders (R423), so the copy always has them.
    for (const dir of [CLI, join(".gemini", "config")]) mkdirSync(join(run, dir), { recursive: true, mode: 0o700 });
    // The sign-in is a link to the pipe signedInLaunch fills, never a copy of the file.
    const link = join(run, SIGN_IN), fd = `/dev/fd/${SIGN_IN_FD}`;
    symlinkSync(fd, link);
    invariant(readlinkSync(link) === fd, `a run home's sign-in links to ${fd}`);
  } catch (e) {
    removeRun(run); rmSync(ownerFile(run), { force: true });
    throw e;
  }
  return run;
}

/** Deletes a run's home. Reads nothing in it. */
export function closeRunHome(run: string, persistent: string, root: string = agyRunsRoot(persistent)): void {
  const realRoot = realpathSync(root), realRun = realpathSync(run);
  const rel = relative(realRoot, realRun);
  invariant(/^run-[A-Za-z0-9]+$/.test(rel) && lstatSync(join(realRoot, rel)).isDirectory(), `not a run home under ${realRoot}: ${realRun}`);
  removeRun(join(realRoot, rel));
  rmSync(ownerFile(join(realRoot, rel)), { force: true });
}
