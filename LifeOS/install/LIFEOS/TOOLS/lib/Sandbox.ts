/**
 * Sandbox.ts — the one macOS (Seatbelt) confinement for running code LifeOS did not write and nobody has ratified.
 *
 * Its callers: the Achilles lander runs worker-made tests under it (AchillesRemediate.makeSandboxedSpawn), and Assay's
 * model checker runs an ISA's model block under it (LIFEOS/ASSAY/Model.ts).
 *
 * The profile: the whole filesystem is readable except the credential stores (credentialReadDenies: keychains, ssh,
 * cloud and package-manager credentials, gh, netrc, git credentials, agent CLI auth files, browser profiles, every
 * .env and the config root's .env), writes land only in the scratch roots (the temp dirs) and never under the Bun
 * install (bunInstallRoots, denied after the scratch allow so no scratch root can re-open it), and the network
 * reaches only this machine, with no way to open it: an opt-in that gave a run the internet while the home stayed
 * readable could send private files out, and no caller used it (rc review, 2026-12-07). Where the sandbox cannot be applied (not macOS, or sandbox-exec missing) nothing runs: the
 * result is SANDBOX_UNAVAILABLE_CODE, never an unconfined run.
 */
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { invariant } from "../Invariant";
import { claudeDirFor, expandPathFrom, lifeosDirFor } from "../Paths";
import { loadLifeosConfig } from "../LifeosConfig";
import { agyHome, signInFile } from "./AgyHome";

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
/** Exit code a refused run reports: the sandbox could not be applied, so nothing ran. */
export const SANDBOX_UNAVAILABLE_CODE = 126;
/**
 * No confined run starts a GUI app: the exec of any app bundle's main program is refused. Inside a profile that cannot
 * reach launch services such a program aborts at start and macOS puts a crash dialog on the screen; inside one that
 * can, it opens a window on the user's desktop. Programs inside a framework still run (the system Python is a
 * Python.app inside Python.framework). lib/gemini-worker.sb ends on the same line; Sandbox.guiapp.test.ts holds the
 * two together.
 */
export const GUI_APP_EXEC_DENY = '(deny process-exec* (require-all (regex #"\\.app/Contents/MacOS/") (require-not (regex #"\\.framework/"))))';

export interface SandboxProfileOptions {
  /** Directories no confined write may touch. Default: bunInstallRoots() for this process and home. */
  bunInstallRoots?: string[];
  /** The LifeOS config root whose .env is denied by name. Default: CLAUDE_CONFIG_DIR, else <home>/.claude. */
  configRoot?: string;
}

/** A path and, when it resolves elsewhere, its real path: Seatbelt matches the resolved path, so both are listed. */
function withReal(p: string): string[] {
  try { const r = realpathSync(p); return r === p ? [p] : [p, r]; } catch { return [p]; }
}

/**
 * The Bun install a confined probe must never write: ~/.bun (bin/ shims and install/global packages run unconfined
 * later), $BUN_INSTALL, and the install the running bun came from (the binary's grandparent, e.g. a Cellar/<version>
 * dir, or its own bin dir when the grandparent is the filesystem root or the home itself).
 */
export function bunInstallRoots(seams: { execPath?: string; home?: string; bunInstall?: string } = {}): string[] {
  const home = seams.home ?? process.env.HOME ?? "";
  const bunInstall = seams.bunInstall ?? process.env.BUN_INSTALL;
  const roots = new Set<string>();
  if (home) roots.add(join(home, ".bun"));
  if (bunInstall) roots.add(bunInstall);
  const exec = seams.execPath ?? process.execPath;
  if (exec && exec.startsWith("/")) {
    for (const bin of withReal(exec)) {
      const binDir = dirname(bin);
      const top = dirname(binDir);
      roots.add(top === "/" || top === home ? binDir : top);
    }
  }
  return [...new Set([...roots].filter((r) => r !== "/" && r !== home).flatMap(withReal))];
}

/**
 * The credential stores a confined probe may not read, as Seatbelt filters: directories as subpaths, single files as
 * literals. Ordinary home and repo files stay readable, since probes still read source, config and ~/.bunfig.toml.
 */
export function credentialReadDenies(home: string, configRoot: string = claudeDirFor(process.env, home)): { subpath: string[]; literal: string[] } {
  const appSupport = join(home, "Library", "Application Support");
  const subpath = [
    ".ssh", ".aws", ".gnupg", ".config/gh", ".config/hub", ".config/gcloud", ".azure", ".kube", ".docker",
    ".password-store", ".config/op", ".gemini", ".codex", ".config/fleet/codex-accounts", "Library/Keychains", "Library/Cookies",
    "Library/Containers/com.apple.Safari", "Library/Safari",
    // the same stores where Linux keeps them (Fleet machines)
    ".mozilla", ".config/google-chrome", ".config/chromium", ".config/BraveSoftware", ".config/microsoft-edge", ".config/vivaldi", ".local/share/keyrings",
  ].map((r) => join(home, r));
  subpath.push("/Library/Keychains", "/private/var/db/SystemKey");
  for (const b of ["Google/Chrome", "Google/Chrome Beta", "Google/Chrome Canary", "Chromium", "BraveSoftware", "Microsoft Edge", "Arc", "Vivaldi", "com.operasoftware.Opera", "Firefox", "zen"]) subpath.push(join(appSupport, b));
  const literal = [
    ".netrc", ".git-credentials", ".config/git/credentials", ".npmrc", ".yarnrc", ".yarnrc.yml", ".pypirc",
    ".cargo/credentials", ".cargo/credentials.toml", ".gem/credentials", ".terraform.d/credentials.tfrc.json",
  ].map((r) => join(home, r));
  literal.push(join(configRoot, ".env"), join(configRoot, ".credentials.json"), join(configRoot, "credentials.env"));
  const lifeos = lifeosCredentialReadDenies(home, configRoot);
  return { subpath: [...new Set([...subpath.flatMap(withReal), ...lifeos.subpath])], literal: [...new Set([...literal.flatMap(withReal), ...lifeos.literal])] };
}

/** LifeOS's credential paths remain denied even when a worker profile opens its own home. */
export function lifeosCredentialReadDenies(home: string, configRoot = claudeDirFor(process.env, home)): { subpath: string[]; literal: string[] } {
  const user = join(lifeosDirFor({ ...process.env, CLAUDE_CONFIG_DIR: configRoot }, home), "USER");
  const data = process.env.LIFEOS_CONFIG_DIR || join(home, ".config", "LIFEOS");
  const subpath = [join(user, "CONFIG", "CREDENTIALS"), join(expandPathFrom(data, home), "USER", "CONFIG", "CREDENTIALS")];
  // The Gemini workers' Antigravity sign-in: agy gets it on a one-shot pipe (lib/AgyHome.ts signedInLaunch), so no
  // sandboxed process, agy's own tools included, ever needs to read the file (rc review, 2026-12-07).
  const literal = [join(expandPathFrom(data, home), "credentials.env"), signInFile(agyHome(process.env, home))];
  let configured: ReturnType<typeof loadLifeosConfig> | undefined;
  try { configured = loadLifeosConfig({ path: process.env.LIFEOS_CONFIG_PATH ?? join(user, "CONFIG", "LIFEOS_CONFIG.toml") }); }
  catch { /* no applicable install config */ }
  if (configured?.paths.userDir) subpath.push(join(configured.paths.userDir, "CONFIG", "CREDENTIALS"));
  for (const file of [process.env.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE, configured?.integrations.google?.credentialsFile]) {
    if (file) literal.push(resolve(expandPathFrom(file, home)));
  }
  return { subpath: [...new Set(subpath.flatMap(withReal))], literal: [...new Set(literal.flatMap(withReal))] };
}

/**
 * The Seatbelt profile. Path values are asserted free of quote, backslash and newline so a path can never close its
 * own string and add a rule.
 */
export function sandboxProfile(writableRoots: string[], home: string, opts: SandboxProfileOptions = {}): string {
  const lit = (p: string) => { invariant(p.length > 0 && !/["\\\n]/.test(p), "sandbox paths carry no quote, backslash or newline"); return `"${p}"`; };
  const bun = opts.bunInstallRoots ?? bunInstallRoots({ home });
  invariant(bun.length > 0 && !bun.includes("/"), "the Bun install roots are named and never the filesystem root");
  const creds = credentialReadDenies(home, opts.configRoot);
  // This machine only: loopback and local sockets. Nothing off the machine, ever.
  const network = [
    "(deny network*)",
    `(allow network* (local ip "localhost:*") (remote ip "localhost:*") (local ip "*:*"))`,
    "(allow network* (remote unix-socket) (local unix-socket))",
    `(deny network-outbound (remote ip "*:*"))`,
    `(allow network-outbound (remote ip "localhost:*") (remote unix-socket))`,
  ];
  return [
    "(version 1)",
    "(allow default)",
    ...network,
    "(deny file-write*)",
    `(allow file-write* ${["/dev", ...writableRoots].map((p) => `(subpath ${lit(p)})`).join(" ")})`,
    // After the allow: Seatbelt takes the last matching rule, so no scratch root can re-open the Bun install.
    `(deny file-write* ${bun.map((p) => `(subpath ${lit(p)})`).join(" ")})`,
    `(deny file-read* ${creds.subpath.map((p) => `(subpath ${lit(p)})`).join(" ")} ${creds.literal.map((p) => `(literal ${lit(p)})`).join(" ")} (regex #"/\\.env") (regex #"/credentials\\.env$"))`,
    GUI_APP_EXEC_DENY,
  ].join("\n");
}

/**
 * The scratch roots a confined run may write: the temp dirs. Nothing in a repo, the home or the Bun install (~/.bun
 * holds bin/ shims and global packages that run unconfined later; bun test runs without writing it). The `home`
 * parameter stays for callers' signatures.
 */
export function scratchWriteRoots(_home: string = process.env.HOME ?? ""): string[] {
  return [...new Set<string>(["/private/tmp", "/private/var/folders", realpathSync(tmpdir())])];
}

export interface SandboxSeams {
  /** Platform seam; defaults to process.platform. Only darwin has a confinement backend. */
  platform?: NodeJS.Platform;
  /** Sandbox binary seam; defaults to /usr/bin/sandbox-exec. */
  sandboxExec?: string;
  /** Existence seam for the sandbox binary; defaults to fs.existsSync. */
  exists?: (path: string) => boolean;
}

export interface SandboxRunOptions extends SandboxSeams, SandboxProfileOptions {
  cwd?: string;
  input?: string;
  /** The child's whole environment. The caller scrubs it; nothing from process.env is added here. */
  env: Record<string, string | undefined>;
  /** Kill the run (SIGKILL) after this many ms; the run then reports failure. Unset means unbounded (the caller owns the clock). */
  timeoutMs?: number;
  /** The home whose credential stores and ~/.bun are denied. Default: process.env.HOME. */
  home?: string;
}

export interface SandboxRunResult { code: number; out: string; err: string; ran: boolean }

/** Why the sandbox cannot be applied here, or null when it can. */
export function sandboxUnavailable(seams: SandboxSeams = {}): string | null {
  const platform = seams.platform ?? process.platform;
  const sandboxExec = seams.sandboxExec ?? SANDBOX_EXEC;
  const exists = seams.exists ?? existsSync;
  if (platform !== "darwin" || !exists(sandboxExec)) return `sandbox unavailable (platform ${platform}, ${sandboxExec}): refusing to run unratified code unconfined`;
  return null;
}

/** Run argv confined. Never throws for a run failure; a sandbox that cannot be applied runs nothing (`ran: false`). */
export function runSandboxed(argv: string[], o: SandboxRunOptions): SandboxRunResult {
  invariant(argv.length > 0 && typeof argv[0] === "string" && argv[0].length > 0, "a sandboxed run needs a program");
  const refused = sandboxUnavailable(o);
  if (refused) return { code: SANDBOX_UNAVAILABLE_CODE, out: "", err: refused, ran: false };
  const home = o.home ?? process.env.HOME ?? "";
  const profile = sandboxProfile(scratchWriteRoots(home), home || "/nonexistent", { bunInstallRoots: o.bunInstallRoots ?? bunInstallRoots({ home: home || undefined }), configRoot: o.configRoot });
  const cmd = [o.sandboxExec ?? SANDBOX_EXEC, "-p", profile, ...argv];
  const p = spawnSync(cmd[0]!, cmd.slice(1), {
    cwd: o.cwd, input: o.input, encoding: "utf8", env: o.env as NodeJS.ProcessEnv, maxBuffer: 64 * 1024 * 1024,
    ...(o.timeoutMs !== undefined ? { timeout: o.timeoutMs, killSignal: "SIGKILL" as const } : {}),
  });
  if (p.error || p.signal) {
    const why = p.signal ? `killed by ${p.signal}${o.timeoutMs !== undefined ? ` (timeout ${o.timeoutMs}ms)` : ""}` : String(p.error);
    return { code: p.status && p.status !== 0 ? p.status : 1, out: p.stdout ?? "", err: `${p.stderr ?? ""}\n${why}`.trim(), ran: true };
  }
  return { code: p.status ?? 1, out: p.stdout ?? "", err: p.stderr ?? "", ran: true };
}
