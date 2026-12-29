/**
 * Worker lanes on Fleet machines (Fleet ISA F11): a codex worker (Sol, Astra) runs on a fleet box instead of here, and
 * everything about the run except the model's own work stays on the coordinator. Only the task folder travels, minus
 * every credential-named file and the folder's .git; the brief travels as a file; the run signs in with an account the
 * Mac holds (lib/credentials.ts), carried in its private spec, or else with the box's own login. Linux runs belong to transient user units. On macOS,
 * the SSH connection remains the run's lifeline. After it ends, a build run's changes
 * come back into the folder (changed files written, deleted files removed), the box's session log comes back so the
 * model it actually ran on can be read, and the box keeps nothing. Staging first removes the folders of runs that ended
 * without their coordinator removing them (sweepCommand).
 *
 * CodexProgress.ts calls this when it is given --host; Worker.ts passes --host through. The private trees never leave.
 */
import { limitHit, rateLimitedTurn, signInPath } from "./accounts";
import { createHash } from "node:crypto";
import { testAsset } from "./close-proof";
import { controlRuns, mergeComparison, reverseSetup } from "./verify";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readlinkSync, renameSync, symlinkSync, rmdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { firstSecretShape, SECRET_VALUE_SHAPES } from "../../../hooks/lib/egress-shapes";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { invariant } from "../../TOOLS/Invariant";
import { assertSafeDestination, isRegularFile, writeFileNoFollow } from "../../TOOLS/lib/NoFollowWrite";
import { defaultClaudeDir, expandPathFrom } from "../../TOOLS/Paths";
import { threadIdFromText } from "../../TOOLS/CodexObserved";
import { agyHome, agyRunsRoot } from "../../TOOLS/lib/AgyHome";
import { credentialReadDenies } from "../../TOOLS/lib/Sandbox";
import { catchUp, catchUpTarget } from "./catch-up";
import { FLEET_PATH, keepAwake } from "./probe";
import { lifeosDir, loadRoster, sshTransport } from "./roster";
import { assertPlacementAllowed, type WorkerHost, type WorkerRunner } from "./placement";
export { RUN_SIZE, freeRamGb, pickWorkerHost, roomFor, workerRefusal, type HostPick, type PlacedRun, type WorkerHost, type WorkerOptions, type WorkerRunner } from "./placement";
import { installBrokerGrant } from "./unit";
export { forwardTransport, installBrokerGrant } from "./unit";
import { CREDENTIAL_NAMES, ENV_TEMPLATE, PRIVATE_PATHS } from "../jobs/run";
import type { Transport } from "./types";
import { applyPatch, ensureBase, handbackCommand, worktreeAddCommand, type GitSource } from "./repo";
import { depsCommand, gcCommand, leaseCommand } from "./toolchain";
import { sendArchive } from "./stage-archive";
import { DEPS_CACHE_BYTES, HANDED_BACK } from "./retention";
import { CLAUDE_PLAY_FILE, LINK_GUARD, PLAY_FILE, PLAYWRIGHT_FILE, RUN_CREDENTIAL_FILE, RUN_ID, must, pipe, prepareWorktree, remoteDir, stageCaps, stageCheckModules, stageClaudeSupervisor, writeRunSpec } from "./worktree";
export { CLAUDE_PLAY_FILE, CHECK_SCOPE_FILE, INFERENCE_ENDPOINT_FILE, PLAY_FILE, RUN_CREDENTIAL_FILE, RUN_ID, remoteDir, stageClaudeSupervisor, stageSandboxModules } from "./worktree";
import { REINSTALL_FILE } from "../jobs/check-recipe";
import { USE_LONGEST_MS } from "./use";
export { DEPS_CACHE_BYTES };

/** The most a task folder may weigh to travel (2 GiB). A larger folder runs here. */
export const MAX_TRAVEL_BYTES = 2 * 1024 ** 3;

/** Why a path inside the task folder may not travel, or null. One definition with Fleet's job payloads (ISC-15). Pure. */
export function stayReason(rel: string): string | null {
  if (/[\n\r\0]/.test(rel)) return "a name holding a line break";
  if (/(^|\/)\.git(\/|$)/i.test(rel)) return "git metadata"; // any depth, any case: a case-insensitive disk folds .GIT onto .git
  if (CREDENTIAL_NAMES.test(rel) && !ENV_TEMPLATE.test(rel)) return "credential-named";
  if (PRIVATE_PATHS.test(rel)) return "USER or MEMORY path";
  return null;
}

/** The private trees (the LifeOS install and the principal's USER data) never travel, whole or in part. */
export function privateTreeRefusal(dir: string, roots: string[] = privateRoots()): string | null {
  const real = realpathSync(dir);
  for (const root of roots) {
    if (real === root || real.startsWith(root + "/") || root.startsWith(real === "/" ? "/" : real + "/")) return `${real} is or holds a private LifeOS tree (${root}); it never leaves this machine`;
  }
  return null;
}
export function privateRoots(): string[] {
  const out: string[] = [];
  for (const p of [join(lifeosDir(), ".."), join(lifeosDir(), "USER"), join(lifeosDir(), "MEMORY"), defaultClaudeDir(homedir()), join(homedir(), ".config", "LIFEOS")]) {
    try { out.push(realpathSync(p)); } catch { /* absent on this install */ }
  }
  return [...new Set(out)];
}

export type Manifest = { travel: string[]; stay: { path: string; why: string }[]; bytes: number };

/** Files larger than this are never scanned in pieces: some shapes need unbounded context, so a large file stays home. */
export const SCAN_MAX_BYTES = 64 * 1024 ** 2;
/** Whether text holds a secret value, read both as UTF-8 (as the batch payload rule decodes) and byte-for-byte. */
export function textHoldsSecret(bytes: Uint8Array): boolean {
  const utf8 = new TextDecoder().decode(bytes), raw = Buffer.from(bytes).toString("latin1");
  return SECRET_VALUE_SHAPES.some((re) => re.test(utf8) || re.test(raw));
}
/** Whether a file's whole bytes hold a secret value, by the shapes every egress guard uses. */
export function holdsSecretShape(file: string): boolean {
  return textHoldsSecret(readFileSync(file));
}

/** Walks the task folder: what travels, what stays and why, and the weight. Symlinks travel as links. Reads only. */
export function manifest(dir: string): Manifest {
  const travel: string[] = [], stay: Manifest["stay"] = [];
  let bytes = 0;
  const walk = (abs: string) => {
    for (const name of readdirSync(abs)) {
      const full = join(abs, name), rel = relative(dir, full);
      const why = stayReason(rel);
      if (why) { stay.push({ path: rel, why }); continue; }
      const st = lstatSync(full);
      if (st.isDirectory()) walk(full);
      else if (!st.isFile() && !st.isSymbolicLink()) stay.push({ path: rel, why: "a special file" });
      else if (st.isFile() && st.nlink > 1) stay.push({ path: rel, why: "a hard-linked file (it may be another name for a private file)" });
      else if (st.isFile() && st.size > SCAN_MAX_BYTES) stay.push({ path: rel, why: `over ${SCAN_MAX_BYTES / 1024 ** 2} MB, too large to scan for credentials` });
      else if (st.isFile() && holdsSecretShape(full)) stay.push({ path: rel, why: "credential-shaped contents" });
      else { travel.push(rel); bytes += st.isFile() ? st.size : 0; }
    }
  };
  walk(dir);
  return { travel, stay, bytes };
}

/**
 * Copies what travels into a private snapshot and scans the copy, so the bytes that ship are the bytes that were
 * scanned: a file written or swapped after manifest() never travels unscanned. A path that changed shape or now holds a
 * credential moves to `stay`. The caller removes the snapshot.
 */
export function snapshot(dir: string, m: Manifest): { root: string; m: Manifest } {
  const root = mkdtempSync(join(tmpdir(), "fleet-snap-"));
  const travel: string[] = [], stay = [...m.stay];
  let bytes = 0;
  for (const rel of m.travel) {
    const src = join(dir, rel), dst = join(root, rel);
    let st; try { st = lstatSync(src); } catch { stay.push({ path: rel, why: "gone while staging" }); continue; }
    mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
    if (st.isSymbolicLink()) { symlinkSync(readlinkSync(src), dst); travel.push(rel); continue; }
    if (!st.isFile() || st.nlink > 1 || st.size > SCAN_MAX_BYTES) { stay.push({ path: rel, why: "changed while staging" }); continue; }
    copyFileSync(src, dst);
    chmodSync(dst, st.mode & 0o777);
    const copy = lstatSync(dst);
    if (copy.size > SCAN_MAX_BYTES || holdsSecretShape(dst)) { rmSync(dst, { force: true }); stay.push({ path: rel, why: "credential-shaped contents" }); continue; }
    travel.push(rel); bytes += copy.size;
  }
  return { root, m: { travel, stay, bytes } };
}

/**
 * Removes the run folders on a box whose coordinator never removed them, because it died or lost the box: no live
 * supervisor, no unit still active, and nothing at the folder's top level touched for longer than any run may take.
 * A folder whose unit state cannot be read is kept. Runs under /bin/sh on Linux and macOS.
 */
export function sweepCommand(idleMinutes = Math.ceil(USE_LONGEST_MS / 60_000)): string {
  invariant(Number.isSafeInteger(idleMinutes) && idleMinutes > 0, "invalid Fleet sweep age");
  return [
    LINK_GUARD,
    'W="$HOME/fleet/worker"; [ -d "$W" ] || exit 0; rc=0; swept=',
    // A box's login shell may be zsh, where an unmatched glob is an error, so list with find, not a glob.
    'L=$(mktemp) || exit 1; find "$W" -mindepth 1 -maxdepth 1 -type d > "$L" 2>/dev/null || { rm -f "$L"; exit 0; }',
    'while IFS= read -r d; do',
    '  [ -d "$d" ] && [ ! -L "$d" ] || continue',
    `  [ -z "$(find "$d" -maxdepth 1 -mmin -${idleMinutes} 2>/dev/null | head -n 1)" ] || continue`,
    '  p=$(cat "$d/play.pid" 2>/dev/null); [ -n "$p" ] && kill -0 "$p" 2>/dev/null && continue',
    '  if command -v systemctl >/dev/null 2>&1; then',
    '    s=$(systemctl --user show "fleet-run-${d##*/}.service" -p ActiveState 2>/dev/null) || continue',
    '    case "$s" in ActiveState=inactive|ActiveState=failed) ;; *) continue ;; esac',
    '  fi',
    '  find "$d" -type d -exec chmod u+rwx {} + 2>/dev/null; rm -rf "$d" || rc=1; swept=1',
    'done < "$L"; rm -f "$L"',
    'if [ -n "$swept" ] && [ -d "$HOME/fleet-repos" ]; then find "$HOME/fleet-repos" -mindepth 1 -maxdepth 1 -type d -name "*.git" | while IFS= read -r b; do git -C "$b" worktree prune || rc=1; done; fi',
    'exit $rc',
  ].join("\n");
}
/** The run's scratch codex home on the box: the Mac-held login worker-play.ts writes from the spec, or a link to the box's own. */
export const CODEX_DIR = "codexhome";

export type TarEntry = { name: string; kind: "file" | "dir" | "other"; mode: number; data: Uint8Array };

/**
 * Reads a tar archive held in memory, so nothing a box sends is ever unpacked by the tar program: this code sees every
 * entry's type and decides what to write. Regular files and folders are named as such; a link of either kind, a device,
 * a sparse file or anything else is `other` and carries no data. Long names (ustar prefix, pax `path`, GNU L) resolve.
 * Throws on a header it cannot size. Pure.
 */
export function readTar(buf: Uint8Array): TarEntry[] {
  const text = (a: number, b: number) => { let e = a; while (e < b && buf[e] !== 0) e++; return new TextDecoder().decode(buf.subarray(a, e)); };
  const out: TarEntry[] = [];
  let at = 0, longName: string | null = null;
  while (at + 512 <= buf.length) {
    const head = buf.subarray(at, at + 512);
    if (head.every((b) => b === 0)) break;
    invariant((head[124]! & 0x80) === 0, "a tar entry from the box has a size this reader does not take");
    const size = parseInt(text(at + 124, at + 136).trim() || "0", 8);
    invariant(Number.isInteger(size) && size >= 0 && at + 512 + size <= buf.length, "a tar entry from the box runs past the archive");
    const type = String.fromCharCode(head[156] || 48);
    const data = buf.subarray(at + 512, at + 512 + size);
    const prefix = text(at + 257, at + 262) === "ustar" ? text(at + 345, at + 500) : "";
    const own = text(at, at + 100);
    const mode = parseInt(text(at + 100, at + 108).trim() || "644", 8) & 0o777;
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") { longName = new TextDecoder().decode(data).replace(/\0+$/, ""); continue; }
    if (type === "x") {
      for (const rec of new TextDecoder().decode(data).split("\n")) { const m = /^\d+ path=(.*)$/s.exec(rec); if (m) longName = m[1]!; }
      continue;
    }
    if (type === "g" || type === "K") continue;
    const name = longName ?? (prefix ? `${prefix}/${own}` : own);
    longName = null;
    const kind = type === "0" || type === "7" ? "file" : type === "5" ? "dir" : "other";
    out.push({ name: name.replace(/^\.\//, "").replace(/\/+$/, ""), kind, mode, data: kind === "file" ? data : new Uint8Array() });
  }
  return out;
}

/** The box-side Rex view of a run (F19): the play script starts it; the run never depends on it (ISC-236). */
export const VIEW_FILE = join(import.meta.dir, "..", "jobs", "rex-view.ts");

/** The doctrine a run carries, by name in the run's context folder and path in the install (Agents ISC-1124, Fleet ISC-1128). */
export const CONTEXT_FILES = [["CONSTITUTION.md", "LIFEOS/CONSTITUTION.md"], ["PREFERENCES.md", "LIFEOS/USER/CONFIG/PREFERENCES.md"]] as const;

/**
 * The Constitution and the Preferences as they stand in the install right now, for one run to carry. A file the install
 * lacks is left out. A file holding anything secret-shaped stops the run before a byte travels (Fleet ISC-1129). Pure
 * but for reading the two files.
 */
export function contextFiles(root: string = join(lifeosDir(), "..")): { name: string; bytes: Uint8Array }[] {
  const out: { name: string; bytes: Uint8Array }[] = [];
  for (const [name, rel] of CONTEXT_FILES) {
    let text: string;
    try { text = readFileSync(join(root, rel), "utf8"); } catch { continue; }
    const shape = firstSecretShape(text);
    if (shape) throw new Error(`${rel} holds something shaped like a secret (${shape}); no run carries it to a Fleet machine until it is moved out`);
    out.push({ name, bytes: new TextEncoder().encode(text) });
  }
  return out;
}

function digest(data: Uint8Array | string) {
  return createHash("sha256").update(data).digest("hex");
}

function fingerprint(path: string): string {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) return "link:" + digest(readlinkSync(path, "buffer"));
  if (!st.isFile() || st.nlink !== 1 || st.size > SCAN_MAX_BYTES) return "other";
  return digest(readFileSync(path));
}

/** Retry and terminal failure may only discard this coordinator's unlaunched staging tree. */
function clearOwnedStaging(owner: string) {
  invariant(typeof owner === "string" && /^[a-f0-9-]{36}$/.test(owner), "invalid staging owner");
  return `if [ -d "$d" ] && [ ! -L "$d" ] && [ -d "$d/.staging-${owner}" ]; then
  for marker in play.pid out.jsonl unit.result exit ended final.txt ${HANDED_BACK}; do
    [ ! -e "$d/$marker" ] || { echo "refusing to replace a run with $marker" >&2; exit 45; }
  done
  rmdir "$d/.staging-${owner}"
  find "$d" -type d -exec chmod u+rwx {} +
  rm -rf "$d"
fi`;
}

/** Every bounded step of `stage` together. A staging run silent for longer, with no coordinator, has ended. */
export const STAGING_LIMIT_MS = 7_200_000;

const INSTALL_INPUT = /(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|\.nvmrc|\.npmrc)$|^\.fleet\/setup\.sh$/;

/** Whether `merge` in `root` merges its two parents with no conflict in a file that selects the toolchain or dependencies,
 *  or in the setup script staging runs before the agent. A commit with one parent, an earlier build's change on the current
 *  base, counts when it changes none of those files. */
export function installableMerge(root: string, merge: string): boolean {
  if (spawnSync("git", ["rev-parse", "--verify", "--quiet", merge + "^2"], { cwd: root }).status !== 0) {
    const changed = spawnSync("git", ["diff", "--name-only", "--no-renames", "-z", merge + "^1", merge], { cwd: root, encoding: "utf8" });
    return changed.status === 0 && !changed.stdout.split("\0").some(file => INSTALL_INPUT.test(file));
  }
  const merged = spawnSync("git", ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", merge + "^1", merge + "^2"],
    { cwd: root, encoding: "utf8" });
  const [tree, ...conflicted] = (merged.stdout ?? "").split("\0");
  if ((merged.status !== 0 && merged.status !== 1) || !/^[0-9a-f]{40,64}$/.test(tree!)) return false;
  return !conflicted.some(file => INSTALL_INPUT.test(file));
}

export type Staged = { hashes?: Record<string, string>; host: WorkerHost; id: string; shipped: string[]; stayed: Manifest["stay"]; bytes: number; runner?: WorkerRunner; git?: GitSource };
export type CollectSource = Omit<Staged, "git"> & { git?: Pick<GitSource, "root" | "base" | "key"> };

/**
 * Puts one run on the box: a private run folder, the task folder minus what stays, the brief, the supervisor, and a
 * scratch codex home: empty for a Mac-held account (its login comes in the spec), else holding a link to the box's own
 * codex login. Throws with the reason on any failure, and removes whatever it already put there unless a Linux staging
 * record owns the retry.
 */
export async function stage(o: { host: WorkerHost; id: string; cwd: string; prompt: string; transport?: Transport; runner?: WorkerRunner; git?: GitSource; unit?: boolean; verify?: boolean; verifyReverse?: string; stagingOwner?: string; onToolchain?: (note: string) => void; account?: string; macHeld?: boolean }): Promise<Staged> {
  // Quality checks can stage directly without reserving a worker lease.
  const { roster, machine } = assertPlacementAllowed(o.host.name, o.transport);
  const target = catchUpTarget(roster, machine);
  if (target) {
    const reason = await catchUp(target, o.transport);
    if (reason) throw new Error(`${target.name} ${reason}`);
    assertPlacementAllowed(o.host.name, o.transport);
  }
  const codexAuth = signInPath("codex", o.account ?? "default");
  const linkLogin = o.macHeld ? "" : `if [ -f "${codexAuth}" ]; then ln -s "${codexAuth}" "$d/${CODEX_DIR}/auth.json"; fi`;
  const claude = o.runner === "claude";
  invariant(RUN_ID.test(o.id), `worker run id must be a short safe label, got ${o.id}`);
  const t = o.transport ?? sshTransport, d = remoteDir(o.id);
  const priv = privateTreeRefusal(o.cwd);
  if (priv) throw new Error(priv);
  // Git mode: the box's own worktree of the base commit replaces the copied folder; nothing here travels but a bundle.
  if (textHoldsSecret(new TextEncoder().encode(o.prompt))) throw new Error("the brief holds a credential-shaped value; it never goes to a fleet machine");
  let hashes: Record<string, string> | undefined;
  let m = o.git ? { travel: [], stay: [], bytes: 0 } as Manifest : manifest(o.cwd);
  if (m.bytes > MAX_TRAVEL_BYTES) throw new Error(`the task folder is ${Math.round(m.bytes / 1024 ** 2)} MB, over the ${MAX_TRAVEL_BYTES / 1024 ** 3} GB a worker folder may carry; run it here`);
  must(await pipe(t, o.host, `export PATH=${FLEET_PATH}; ${sweepCommand()}`, undefined, 600_000), "removing the folders of ended runs");
  // Check retention before creating the run folder. Uncollected runs may already exceed the box's storage limit.
  const room = await pipe(t, o.host, `export PATH=${FLEET_PATH}; ${gcCommand(DEPS_CACHE_BYTES)}`, undefined, 600_000);
  if (room.code !== 0) throw new Error(`${o.host.name} refuses a new run: ${room.err.trim().split("\n").at(-1) || `retention exited ${room.code}`}`);
  // A staging record is saved before the first SSH write. Its run ID alone cannot establish ownership.
  const owner = o.stagingOwner;
  if (owner !== undefined) invariant(o.unit, "invalid staging owner");
  const claim = owner ? `${clearOwnedStaging(owner)}
mkdir "$d"
mkdir "$d/.staging-${owner}"` : 'mkdir "$d"';
  // Never enter the cleanup handler until exclusive creation has succeeded.
  must(await pipe(t, o.host, `set -e; umask 077; ${LINK_GUARD}; d=${d}; mkdir -p "$HOME/fleet/worker"; ${claim}`), "claiming the run folder");
  try {
    must(await pipe(t, o.host, `set -e; umask 077; export PATH=${FLEET_PATH}; d=${d}; ${leaseCommand('"$d"')}; ${claude ? `mkdir -p "$d/work" "$d/home" "$d/tmp"` : `mkdir -p "$d/work" "$d/${CODEX_DIR}"; ${linkLogin}`}`), "making the run folder");
    if (o.git) {
      await ensureBase((cmd, input) => pipe(t, o.host, cmd, input), o.git);
      // A merge that conflicts in a manifest, lockfile or pin installs from its clean tip parent, and again after the agent.
      const fromTip = !!o.git.checkBase && !installableMerge(o.git.root, o.git.base);
      const setupSource = fromTip ? { ...o.git, base: o.git.checkBase! } : o.git;
      must(await pipe(t, o.host, `set -e; d=${d}; rmdir "$d/work"; ${worktreeAddCommand("$d", setupSource)}`), "making the run's worktree");
      const runDir = await prepareWorktree(t, o.host, o.id, fromTip ? undefined : o.git.defaultPins, o.git.defaultBranch, o.onToolchain);
      if (setupSource.base !== o.git.base) {
        must(await pipe(t, o.host, `d=${d}; git -C "$d/work" -c core.hooksPath=/dev/null checkout -q --force --detach ${o.git.base}`), "checking out the merge for repair");
        must(await pipe(t, o.host, `d=${d}; cat > "$d/${REINSTALL_FILE}"`, new TextEncoder().encode(`export PATH=${FLEET_PATH}; ${depsCommand(runDir)}\n`)), "writing the dependency reinstall");
      }
      if (o.verifyReverse) {
        invariant(o.verify && claude && /^[a-f0-9]{40}$/.test(o.verifyReverse), "reverse proof requires a verification worktree");
        const { root, base } = o.git, fix = o.verifyReverse;
        const changed = (from: string, to: string) => execFileSync("git", ["diff", "--no-renames", "--name-only", "-z", from, to],
          { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 ** 2 }).split("\0").filter(Boolean);
        const controls = controlRuns(o.prompt, base, fix);
        if (controls.length) {
          must(await pipe(t, o.host, `d=${d}; cat > "$d/control.json"`, new TextEncoder().encode(JSON.stringify(controls))), "writing the control runs");
          const assets = changed(fix, base).filter(testAsset).map(p => p + "\0").join("");
          must(await pipe(t, o.host, `d=${d}; cat > "$d/main-tests"`, new TextEncoder().encode(assets)), "writing main's test files");
        }
        const setup = reverseSetup(base, fix, changed(fix + "^1", fix), controls.length > 0);
        must(await pipe(t, o.host, `set -e; d=${d}; cd "$d/work"; ${setup}`, undefined, 600_000), "reverse-applying the non-test fix");
        const marker = await pipe(t, o.host, `d=${d}; cat "$d/reverse-ok"`);
        must(marker, "reading the reverse marker");
        if (new TextDecoder().decode(marker.out).startsWith("control:")) o.onToolchain?.(mergeComparison(fix));
      }
      must(await pipe(t, o.host, `d=${d}; touch "$d/stamp"`), "stamping the run");
    } else {
      const snap = snapshot(o.cwd, m);
      m = snap.m;
      const listFile = join(mkdtempSync(join(tmpdir(), "fleet-worker-")), "list");
      try {
        hashes = Object.fromEntries(m.travel.map(p => [p, fingerprint(join(snap.root, p))]));
        // NUL-separated and ./-prefixed, so no name is read as a tar option or a -C line.
        writeFileSync(listFile, m.travel.map((p) => `./${p}\0`).join(""));
        await sendArchive(snap.root, listFile, t(o.host, `set -e; d=${d}; tar -xf - -C "$d/work"; touch "$d/stamp"; sleep 1`));
      } finally { rmSync(dirname(listFile), { recursive: true, force: true }); rmSync(snap.root, { recursive: true, force: true }); }
    }
    // Verify commands start at the checkout root even when --cwd selects a nested package.
    const brief: string = !o.verify && o.git && o.git.sub !== "." ? `You are in a git checkout of the whole repository at commit ${o.git.base}. Your task folder is \`${o.git.sub}\`; work there unless the task needs other files.\n\n${o.prompt}` : o.prompt;
    const briefBytes = new TextEncoder().encode(brief);
    if (textHoldsSecret(briefBytes)) throw new Error("the brief holds a credential-shaped value; it never goes to a fleet machine");
    must(await pipe(t, o.host, `d=${d}; cat > "$d/prompt.txt"`, briefBytes), "writing the brief");
    // The doctrine, copied from the install at this moment, read-only, and gone with the run folder (Fleet ISC-1128).
    for (const f of contextFiles()) must(await pipe(t, o.host, `set -e; umask 077; d=${d}; mkdir -p "$d/context"; cat > "$d/context/${f.name}"; chmod 0400 "$d/context/${f.name}"`, f.bytes), `writing ${f.name}`);
    if (claude) await stageClaudeSupervisor(o.host, o.id, t);
    else {
      must(await pipe(t, o.host, `d=${d}; cat > "$d/playwright.ts"`, readFileSync(PLAYWRIGHT_FILE)), "writing browser discovery");
      for (const file of ["codex-vendor.ts", "inference-endpoint.ts"]) {
        must(await pipe(t, o.host, `d=${d}; cat > "$d/${file}"`, readFileSync(join(import.meta.dir, "..", "jobs", file))), `writing ${file}`);
      }
      if (o.git) {
        await stageCheckModules(o.host, d, t);
        must(await pipe(t, o.host, `d=${d}; cat > "$d/claude-play.ts"`, readFileSync(CLAUDE_PLAY_FILE)), "writing the check runner");
      }
      must(await pipe(t, o.host, `d=${d}; cat > "$d/play.ts"`, readFileSync(PLAY_FILE)), "writing the supervisor");
      must(await pipe(t, o.host, `d=${d}; cat > "$d/run-credential.ts"`, readFileSync(RUN_CREDENTIAL_FILE)), "writing the credential handoff");
    }
    if (o.unit || o.host.linux) await stageCaps(o.host, o.id, t);
    must(await pipe(t, o.host, `d=${d}; cat > "$d/view.ts"`, readFileSync(VIEW_FILE)), "writing the Rex view");
  } catch (e) {
    if (!o.unit) await cleanup({ host: o.host, id: o.id, transport: t }).catch(() => undefined);
    throw e;
  }
  return { host: o.host, id: o.id, hashes, shipped: m.travel, stayed: m.stay, bytes: m.bytes, ...(claude ? { runner: "claude" as const } : {}), ...(o.git ? { git: o.git } : {}) };
}

/** What the coordinator asks of one codex run on a box. `net: "local"` is CodexProgress's `--net local`. `credential`
 *  is a Mac-held account's token or Codex login (lib/credentials.ts; a Codex one without its refresh token): it travels
 *  only inside this spec. `accountHeld: "mac"` tells the box the account is the Mac's, so a spec without its credential
 *  never falls back to a box sign-in. `broker` is also how a Mac-held Codex run asks for its login again (/codex-login). */
export type RemoteSpec = {
  limits?: import("../jobs/check-recipe").CheckLimits; verifyVite?: { packageDir: string; dirs: string[] };
  model: string; effort: string; sandbox: string; net?: "off" | "local"; title?: string; group?: string;
  checks?: import("./repo").CheckSpec[]; git?: Pick<GitSource, "key" | "base" | "checkBase" | "defaultBranch">;
  testData?: import("../jobs/check-recipe").TestData[];
  runId?: string; agentMs?: number; account?: string; accountHeld?: "mac"; credential?: import("./credentials").Credential;
  broker?: { port: number; grant: string; cfAccount?: string };
  mcpServers?: import("../jobs/claude-play").McpEndpoint[];
};

/**
 * The paths a run on a box may not read (ISC-1118): everything a run on this machine is kept from
 * (CodexProgress.ts runDenies: the one credential list every confined lane uses, the Google lanes' sign-in copies,
 * Claude Code's account file, the private security folder), computed for a stand-in home and cut back to paths under
 * the home folder plus the absolute ones, because the box's home is not this one. The box joins them to its own home. Pure.
 */
export function boxDenies(): { home: string[]; abs: string[] } {
  const root = "/lifeos-box-home";
  const d = credentialReadDenies(root, join(root, ".claude")), agy = agyHome({}, root);
  const all = [...new Set([...d.subpath, ...d.literal, agy, agyRunsRoot(agy), join(root, ".claude.json"), join(root, ".claude", "LIFEOS", "USER", "SECURITY"), join(root, ".config", "LIFEOS", "USER", "SECURITY")])];
  return { home: all.filter((p) => p.startsWith(`${root}/`)).map((p) => p.slice(root.length + 1)), abs: all.filter((p) => !p.startsWith(`${root}/`)) };
}

// Read over SSH, independent of caller-supplied HTTP headers. Never let an
// unavailable box or a malformed deadline turn into an unbounded grant.
export async function brokerDeadline(host: WorkerHost, id: string, agentMs: number) {
  const result = await pipe(sshTransport, host, `cat ${remoteDir(id)}/broker/deadline`, undefined, 10_000);
  const expiresAt = Number(new TextDecoder().decode(result.out));
  if (result.code !== 0 || !Number.isSafeInteger(expiresAt) || expiresAt <= 0) throw new Error("invalid Fleet broker deadline");
  return Math.min(expiresAt, Date.now() + agentMs);
}

/** The spec travels on SSH stdin, never in an argv or a systemd property, and lands mode 600 in the run folder: with a
 *  Mac-held account's credential in it, the box's play script moves that out before the agent starts. */
export async function writeSpec(host: WorkerHost, id: string, spec: RemoteSpec, caps?: import("./run-caps").RunCaps, transport: Transport = sshTransport) {
  const broker = spec.broker && { port: spec.broker.port, cfAccount: spec.broker.cfAccount };
  const bytes = Buffer.from(JSON.stringify({ ...spec, group: spec.group ?? host.name, broker, deny: boxDenies(), unit: !!caps, caps }));
  // A unit gets its grant on the follow connection, after SSH has bound the reverse forward.
  if (spec.broker && !caps) {
    must(await pipe(transport, host, `cd ${remoteDir(id)} || exit 44\n${installBrokerGrant()}`, Buffer.from(spec.broker.grant)), "writing the broker grant");
  }
  await writeRunSpec(host, id, bytes, transport);
}

/** The command that runs codex on the box under the supervisor; its stdin is the lifeline. */
export function playCommand(id: string): string {
  invariant(RUN_ID.test(id), `worker run id must be a short safe label, got ${id}`);
  return `export PATH=${FLEET_PATH}; d=${remoteDir(id)}; ${keepAwake('bun "$d/play.ts" "$d"')}`;
}

/** Spawns the remote run as a detached local process (the ssh), stdin held open, so CodexProgress supervises it like a local child. */
export async function spawnRemote(staged: Staged, spec: RemoteSpec, transport: Transport = sshTransport) {
  invariant(!staged.host.linux, "Linux workers require a transient unit");
  await writeSpec(staged.host, staged.id, spec, undefined, transport);
  const { argv, env } = transport(staged.host, playCommand(staged.id));
  return spawn(argv[0]!, argv.slice(1), { stdio: ["pipe", "pipe", "pipe"], detached: true, env: { ...process.env, ...env } });
}

/** A tar listing entry that would write outside the folder it is unpacked into. Pure. */
export function unsafeEntry(name: string): boolean {
  const n = name.replace(/^\.\//, "");
  return n.startsWith("/") || n.split("/").includes("..");
}

/** `patch`: in git mode, the patch the run handed back and this checkout took, which names the run as that change's builder. */
export type Collected = { final: string; changed: string[]; removed: string[]; skipped: string[]; sessionsDir: string | null; agentTimedOut?: boolean; signal?: string; limited?: boolean; patch?: Uint8Array };

/**
 * The folder `rel` names under `root`, made when missing, walked one part at a time so that no part is a link and no
 * part is a file: a path built that way cannot leave root. Returns the folder, or why it cannot be used. Makes nothing
 * outside root, since it stops at the first part that is not a plain folder.
 */
function safeDir(root: string, rel: string, mode = 0o755): { ok: true; dir: string } | { ok: false; why: string } {
  let dir = realpathSync(root);
  for (const part of rel.split("/").filter((p) => p && p !== ".")) {
    if (part === "..") return { ok: false, why: "outside the folder" };
    dir = join(dir, part);
    let st: ReturnType<typeof lstatSync> | null = null;
    try { st = lstatSync(dir); } catch { /* missing */ }
    if (!st) { mkdirSync(dir, { mode }); continue; }
    if (st.isSymbolicLink()) return { ok: false, why: "its folder here is a link" };
    if (!st.isDirectory()) return { ok: false, why: "its folder here is a file" };
  }
  return { ok: true, dir };
}

/**
 * Places one regular file's bytes at `rel` under `root`, or says why not. Its folder is walked by safeDir; the
 * bytes go to a temp file beside it and are renamed over the name, so a link or a read-only file already there is
 * replaced rather than written through, and a folder already there is left alone. Keeps the mode.
 */
function placeFile(data: Uint8Array, mode: number, root: string, rel: string): string | null {
  if (unsafeEntry(rel)) return "outside the folder";
  const parent = safeDir(root, dirname(rel));
  if (!parent.ok) return parent.why;
  const dest = join(parent.dir, rel.split("/").pop()!);
  try {
    // A folder emptied by the removals (a folder that became a file there) gives way; one still holding files here never does.
    if (lstatSync(dest).isDirectory()) { if (readdirSync(dest).length) return "a folder here has that name"; rmdirSync(dest); }
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  const tmp = join(parent.dir, `.fleet-in-${process.pid}-${Math.random().toString(36).slice(2)}`);
  writeFileSync(tmp, data, { mode: mode || 0o644, flag: "wx" });
  chmodSync(tmp, mode || 0o644);
  renameSync(tmp, dest);
  return null;
}

// Never hash through a redirected parent. Missing leaves can mean a completed deletion on a previous attempt.
function localContent(root: string, rel: string): string | undefined {
  const parts = rel.split("/");
  let dir = root;
  try {
    for (const part of parts.slice(0, -1)) {
      dir = join(dir, part);
      const st = lstatSync(dir);
      if (!st.isDirectory()) return st.isSymbolicLink() ? "redirected" : undefined;
    }
    const path = join(root, rel);
    return lstatSync(path).isDirectory() ? "directory" : fingerprint(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function savePartial({ resultDir, reason }: { resultDir: string; reason: string }, data: Uint8Array | string) {
  const target = join(resultDir, `${reason}.patch`);
  // Retries share a slug directory. Preserve any earlier attempt with different edits.
  try {
    if (lstatSync(target).isFile()) {
      if (readFileSync(target).equals(Buffer.from(data))) return;
      renameSync(target, join(resultDir, `${reason}-${crypto.randomUUID()}.patch`));
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  writeFileNoFollow(target, data, { mode: 0o600, durable: true });
}

function claudeSessionId(events: string): string | null {
  for (const line of events.split("\n")) {
    if (!line.includes("session_id")) continue;
    try {
      const row = JSON.parse(line);
      if (typeof row.session_id === "string" && (row.type === "result" || (row.type === "system" && row.subtype === "init"))) return row.session_id;
    } catch { continue; }
  }
  return null;
}

function transcriptTarget(dir: string, name: string): string | null {
  const parent = safeDir(isAbsolute(dir) ? "/" : ".", dir, 0o700);
  if (!parent.ok) throw new Error(parent.why);
  const target = assertSafeDestination(join(parent.dir, name));
  return isRegularFile(target) && (lstatSync(target).mode & 0o777) === 0o600 ? null : target;
}

async function copyTranscript(staged: CollectSource, transport: Transport, events: string, sessions: TarEntry[]) {
  const { transcriptDir } = loadRoster();
  if (!transcriptDir) return;
  const { host, id } = staged, claude = staged.runner === "claude";
  if (!RUN_ID.test(host.name)) throw new Error("invalid transcript host");
  const dir = expandPathFrom(transcriptDir, homedir());
  const name = `${host.name}-${id}${claude ? "" : ".codex"}.jsonl`;
  let target = transcriptTarget(dir, name);
  if (!target) return;

  const session = claude ? claudeSessionId(events) : threadIdFromText(events);
  if (session !== null && !RUN_ID.test(session)) throw new Error("invalid session id");
  if (claude) {
    const archive = await pipe(transport, host, `${LINK_GUARD}; d=${remoteDir(id)}
      [ ! -L "$d" ] && [ ! -L "$d/home" ] && [ ! -L "$d/home/.claude" ] && cd "$d/home/.claude" || exit 3
      find projects -mindepth 2 -maxdepth 2 -type f -name '${session ?? "*"}.jsonl' -print0 | COPYFILE_DISABLE=1 tar --null -cf - -T -`, undefined, 30_000);
    must(archive, "reading the Claude session");
    sessions = readTar(archive.out);
    // A reattach or a directory replacement can race the transfer.
    target = transcriptTarget(dir, name);
    if (!target) return;
  }
  // A run has a fresh home. Without an event id only a single candidate is unambiguous.
  const candidates = sessions.filter(e => e.kind === "file" && !unsafeEntry(e.name) && (claude
    ? /^projects\/[^/]+\/[^/]+\.jsonl$/.test(e.name) && (!session || e.name.endsWith(`/${session}.jsonl`))
    : /^sessions\/(?:[^/]+\/)*rollout-[^/]+\.jsonl$/.test(e.name) && (!session || e.name.endsWith(`-${session}.jsonl`))));
  if (candidates.length !== 1) throw new Error(`found ${candidates.length} matching sessions`);
  writeFileNoFollow(target, candidates[0]!.data, { mode: 0o600, durable: true });
}

/**
 * After the run: the final message, and for a build run the folder's changes (files written since staging come back;
 * files that were sent and are gone there are removed here, and nothing else here is touched). The box's codex session
 * log lands in `sessionsHome` so the model it ran on can be read. Throws with the reason on a failed step.
 * Only the coordinator knows when it has durably published the result and recovered any outstanding login.
 */
export async function collect(o: { staged: CollectSource; cwd: string; build: boolean; events?: string; loginExpiredDir?: string; partialDir?: string; limitOutput?: { events: string; stderrTail: string; resultDir: string; noAccount?: boolean }; sessionsHome: string; transport?: Transport }): Promise<Collected> {
  invariant(RUN_ID.test(o.staged.id), `worker run id must be a short safe label, got ${o.staged.id}`);
  const t = o.transport ?? sshTransport, d = remoteDir(o.staged.id), host = o.staged.host;
  const fin = await pipe(t, host, `d=${d}; [ -d "$d" ] || exit 44; if [ -f "$d/final.txt" ]; then cat "$d/final.txt"; fi`);
  must(fin, "reading the final message");
  const final = new TextDecoder().decode(fin.out);
  let changed: string[] = [], removed: string[] = [], skipped: string[] = [], patch: Uint8Array | undefined;
  // The box stopped the agent at its own deadline: its half-done tree is never handed back.
  const to = await pipe(t, host, `d=${d}; [ -d "$d" ] || exit 44; if [ -e "$d/agent-timeout" ]; then echo timeout; elif [ -e "$d/agent-signal" ]; then cat "$d/agent-signal"; fi`);
  must(to, "reading the agent's outcome");
  const outcome = new TextDecoder().decode(to.out).trim();
  const agentTimedOut = outcome === "timeout", signal = outcome.startsWith("SIG") ? outcome : undefined;
  // An expired login, a quota hit or a stopped agent leaves recoverable work: it is saved beside the result, never applied.
  const archive = o.loginExpiredDir ? { resultDir: o.loginExpiredDir, reason: "login-expired" }
    : !agentTimedOut && !signal && o.limitOutput && (limitHit(o.limitOutput.stderrTail, o.limitOutput.events, o.staged.runner) || (o.limitOutput.noAccount && rateLimitedTurn(o.limitOutput.events)))
      ? { resultDir: o.limitOutput.resultDir, reason: "limited" }
      : (agentTimedOut || signal) && o.partialDir ? { resultDir: o.partialDir, reason: agentTimedOut ? "timeout" : "stopped" } : null;
  const retrieve = archive || (o.build && !agentTimedOut && !signal);
  if (retrieve && o.staged.git) {
    // One patch against the base, checked against local changes: an edit made here meanwhile is merged or reported, never overwritten.
    const p = await pipe(t, host, handbackCommand(d, o.staged.git));
    must(p, "reading the run's patch");
    if (archive) savePartial(archive, p.out);
    else {
      const r = applyPatch(o.staged.git.root, p.out);
      if (!r.ok) throw new Error(`the run's patch did not apply here (${r.why}); files: ${r.files.join(", ")}`);
      changed = r.files;
      patch = p.out;
    }
  } else if (retrieve) {
    const nul = (b: Uint8Array) => new TextDecoder().decode(b).split("\0").filter(Boolean).map((p) => p.replace(/^\.\//, ""));
    const all = await pipe(t, host, `d=${d}; cd "$d/work" && find . \\( -type f -o -type l \\) -print0`);
    must(all, "listing the folder there");
    const there = nul(all.out);
    // Changed means a new inode change time (a write, rename, copy or mode change all set it; unpacking set it before
    // the stamp) or a path that was never sent. Modification time alone misses a rename.
    const touched = await pipe(t, host, `d=${d}; cd "$d/work" && find . -type f -cnewer "$d/stamp" -print0`);
    must(touched, "finding the changed files");
    const sent = new Set(o.staged.shipped), files = new Set(nul(touched.out));
    const links = await pipe(t, host, `d=${d}; cd "$d/work" && find . -type l -print0`);
    must(links, "listing links there");
    const linkSet = new Set(nul(links.out));
    for (const p of there) if (!sent.has(p) && !linkSet.has(p)) files.add(p);
    for (const p of linkSet) if (!sent.has(p)) skipped.push(`${p} (a link; links never come back)`);
    const kept = o.staged.stayed.map((x) => x.path.toLowerCase());
    for (const p of [...files]) { const lp = p.toLowerCase(); const why = stayReason(p) ?? (unsafeEntry(p) ? "outside the folder" : kept.some((k) => lp === k || lp.startsWith(`${k}/`)) ? "kept here at staging" : null); if (why) { files.delete(p); skipped.push(`${p} (${why})`); } }
    changed = [...files].sort();
    // The whole change set is fetched and read before anything here changes, so a failed transfer changes nothing.
    let byName = new Map<string, TarEntry>();
    if (changed.length) {
      const listed = changed.map((p) => `./${p}\0`).join("");
      const got = await pipe(t, host, `d=${d}; cd "$d/work" && tar --null -cf - -T -`, new TextEncoder().encode(listed));
      must(got, "copying the changes back");
      // Read here, never unpacked by tar: only entries this code sees as regular files are written.
      byName = new Map(readTar(got.out).map((e) => [e.name, e]));
      const bad = changed.filter((p) => byName.get(p)?.kind !== "file");
      if (bad.length) throw new Error(`the box's change set is incomplete (${bad.slice(0, 5).join(", ")}); nothing here was changed`);
    }
    // Removals next, so a file that became a folder (or the reverse) has its old shape gone before the new one lands.
    const thereSet = new Set(there);
    const missing = o.staged.shipped.filter(q => !thereSet.has(q));
    if (archive) {
      savePartial(archive, JSON.stringify({
        changed: changed.map(path => {
          const entry = byName.get(path)!;
          return { path, mode: entry.mode, base64: Buffer.from(entry.data).toString("base64") };
        }),
        removed: missing,
      }));
      changed = [];
    }
    // Check the entire write set before removing anything. A matching destination is already collected.
    const pendingDeletes = archive ? [] : missing;
    const planned = new Map(changed.map(p => [p, digest(byName.get(p)!.data)]));
    function action(p: string): "done" | "apply" | "conflict" {
      const local = localContent(o.cwd, p), target = planned.get(p);
      const before = Object.hasOwn(o.staged.hashes ?? {}, p) ? o.staged.hashes![p] : undefined;
      if (local === target && (local === undefined || local !== before)) return "done";
      if (local === "directory") {
        if (!target && changed.some(q => q.startsWith(p + "/"))) return "done";
        if (target && pendingDeletes.some(q => q.startsWith(p + "/"))) return "apply";
      }
      if (sent.has(p) && !before) return "conflict";
      return local === before ? "apply" : "conflict";
    }
    const conflicts = [...pendingDeletes, ...changed].filter(p => action(p) === "conflict");
    if (conflicts.length) throw new Error(`local changes conflict with Fleet edits: ${conflicts.join(", ")}`);
    for (const p of pendingDeletes) {
      const step = action(p);
      if (step === "conflict") throw new Error(`local deletion conflict: ${p}`);
      if (step === "done") { removed.push(p); continue; }
      invariant(!unsafeEntry(p), `a removed path would leave the task folder: ${p}`);
      const parent = safeDir(o.cwd, dirname(p));
      if (!parent.ok) throw new Error(`local deletion conflict: ${p} (${parent.why})`);
      try { unlinkSync(join(parent.dir, p.split("/").pop()!)); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
      removed.push(p);
    }
    for (const p of changed) {
      const step = action(p);
      if (step === "conflict") throw new Error(`local write conflict: ${p}`);
      if (step === "done") continue;
      const e = byName.get(p)!;
      const why = placeFile(e.data, e.mode, o.cwd, p);
      if (why) throw new Error(`local write conflict: ${p} (${why})`);
    }
  }
  let sessionsDir: string | null = null;
  let sessions: TarEntry[] = [];
  if (o.staged.runner !== "claude") {
    const ses = await pipe(t, host, `${LINK_GUARD}; d=${d}
      if [ ! -L "$d" ] && [ ! -L "$d/${CODEX_DIR}" ] && [ ! -L "$d/${CODEX_DIR}/sessions" ] && [ -d "$d/${CODEX_DIR}/sessions" ]; then
        cd "$d/${CODEX_DIR}" && tar -cf - sessions
      fi`);
    must(ses, "reading the worker sessions");
    sessions = readTar(ses.out);
  }
  if (sessions.length) {
    mkdirSync(o.sessionsHome, { recursive: true, mode: 0o700 });
    // Only regular files under sessions/ are kept; a link sent as the folder or inside it carries nothing here.
    let kept = 0;
    for (const e of sessions) {
      if (e.kind !== "file" || unsafeEntry(e.name) || !e.name.startsWith("sessions/")) continue;
      const why = placeFile(e.data, 0o600, o.sessionsHome, e.name);
      if (why) throw new Error(`cannot place worker session ${e.name}: ${why}`);
      kept++;
    }
    if (kept) sessionsDir = o.sessionsHome;
  }
  try { await copyTranscript(o.staged, t, o.events ?? o.limitOutput?.events ?? "", sessions); }
  catch (error) { skipped.push(`session transcript for ${o.staged.id} (${error instanceof Error ? error.message : String(error)})`); }
  return { final, changed, removed, skipped, sessionsDir, agentTimedOut, signal, limited: archive?.reason === "limited", ...(patch && { patch }) };
}

/** Everything the run hands back is here now; only from this point may the box's retention evict the run. */
export async function acknowledgeHandback(host: WorkerHost, id: string, transport: Transport = sshTransport): Promise<void> {
  must(await pipe(transport, host, `d=${remoteDir(id)}; [ -d "$d" ] || exit 44; : > "$d/${HANDED_BACK}"`), "acknowledging the handback");
}

export async function recoverBrief(host: WorkerHost, id: string, bytes: number): Promise<string> {
  invariant(RUN_ID.test(id) && Number.isSafeInteger(bytes) && bytes > 0, "invalid Fleet brief");
  const result = await pipe(sshTransport, host, `tail -c ${bytes} ${remoteDir(id)}/prompt.txt`);
  must(result, "reading the brief for a limited run");
  if (result.out.length !== bytes || textHoldsSecret(result.out)) throw new Error("cannot recover Fleet brief");
  return new TextDecoder().decode(result.out);
}

/** Removes the run's folder from the box. The box keeps nothing (ISC-14). */
export async function cleanup(o: { host: WorkerHost; id: string; transport?: Transport; stagingOwner?: string }): Promise<void> {
  invariant(RUN_ID.test(o.id), `worker run id must be a short safe label, got ${o.id}`);
  if (o.stagingOwner !== undefined) {
    return must(await pipe(o.transport ?? sshTransport, o.host, `set -e; ${LINK_GUARD}; d=${remoteDir(o.id)}; ${clearOwnedStaging(o.stagingOwner)}`, undefined, 60_000), "cleaning interrupted staging");
  }
  must(await pipe(o.transport ?? sshTransport, o.host, `${LINK_GUARD}; d=${remoteDir(o.id)}; { [ -d "$d" ] && find "$d" -type d -exec chmod u+rwx {} + 2>/dev/null; } ; rc=0; if [ -d "$HOME/fleet-repos" ]; then for b in "$HOME"/fleet-repos/*.git; do [ -d "$b" ] && git -C "$b" worktree remove --force "$d/work" 2>/dev/null; done; fi; rm -rf "$d" || rc=1; if [ -d "$HOME/fleet-repos" ]; then for b in "$HOME"/fleet-repos/*.git; do [ -d "$b" ] || continue; git -C "$b" worktree prune || rc=1; l=$(git -C "$b" worktree list --porcelain) || rc=1; printf '%s\\n' "$l" | grep -qxF "worktree $d/work" && rc=1; done; fi; exit $rc`, undefined, 60_000), "cleaning the run folder");
}
