/**
 * Git inside a repository this code did not create, with every program that repository can name switched off.
 *
 * A repo's own config (.git/config, or a file it includes) can name programs git starts by itself during plain reads:
 * core.fsmonitor on status and diff, hooks, a pager, an external diff, a diff driver or a textconv on diff/show/log,
 * a signature verifier when log.showSignature is on, and the clean/smudge/process filter drivers its attributes point
 * at. GlanceQuestion's producers and the ISA code-sync Stop gate both read repos chosen by content, so both build
 * their git argv here (release audit 20261207: the gate ran fsmonitor, gpg and a filter driver from a hostile repo,
 * and the producer list missed the signature verifier and filter drivers).
 */
import { spawnSync } from "node:child_process";

/** Git settings that start a helper program, each turned off whatever the user's or the repository's config says. */
export const GIT_HELPERS_OFF: readonly string[] = [
  "core.fsmonitor=false", "core.hooksPath=/dev/null", "core.pager=cat", "core.sshCommand=false", "protocol.allow=never",
  "core.alternateRefsCommand=", "uploadpack.packObjectsHook=",
  // A commit carrying a signature header makes log and show run the verifier under log.showSignature.
  "log.showSignature=false", "gpg.program=false", "gpg.openpgp.program=false", "gpg.ssh.program=false", "gpg.x509.program=false",
];
/** Subcommands that can run an external diff or a textconv filter unless told not to. */
export const GIT_DIFFING: ReadonlySet<string> = new Set(["diff", "show", "log"]);

/**
 * `argv` (`git`, then the subcommand) as it will run: every helper above off, no pager, and no external diff or textconv
 * for a diffing subcommand. `config` adds -c settings; pass gitFilterDriversOff(<the repo git runs in>) there, since
 * filter drivers take names only that repo's config knows.
 */
export function hardenGitArgv(argv: string[], config: readonly string[]): string[] {
  if (argv[0] !== "git") return argv;
  const [sub, ...rest] = argv.slice(1);
  if (sub === undefined) return argv;
  const diffing = GIT_DIFFING.has(sub) ? ["--no-ext-diff", "--no-textconv"] : [];
  return ["git", ...[...GIT_HELPERS_OFF, ...config].flatMap((kv) => ["-c", kv]), "--no-pager", sub, ...diffing, ...rest];
}

/**
 * The -c settings that switch off every filter driver the config in `repo` gives a command (clean, smudge, process),
 * read with `git config`, which runs none of them. An empty command is no filter, and required=false lets content
 * pass through unfiltered instead of failing. Throws when the config cannot be read, or a driver's name holds "=",
 * which a -c setting cannot carry: the caller then runs no git there.
 */
export function gitFilterDriversOff(repo: string): string[] {
  const r = spawnSync("git", ["-C", repo, ...GIT_HELPERS_OFF.flatMap((kv) => ["-c", kv]), "config", "-z", "--name-only", "--get-regexp", "^filter\\..+\\.(clean|smudge|process)$"], {
    encoding: "utf8", timeout: 5000, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  if (r.status === 1 && !r.stdout) return [];
  if (r.status !== 0) throw new Error(`git config in ${repo} could not be read (${r.error?.message ?? `exit ${r.status}`}), so its filter drivers cannot be switched off`);
  const names = new Set<string>();
  for (const key of r.stdout.split("\0").filter(Boolean)) {
    const name = key.slice("filter.".length, key.lastIndexOf("."));
    if (name.includes("=")) throw new Error(`${repo} names a filter driver whose name holds "=", which git -c cannot switch off`);
    names.add(name);
  }
  return [...names].flatMap((n) => [`filter.${n}.clean=`, `filter.${n}.smudge=`, `filter.${n}.process=`, `filter.${n}.required=false`]);
}
