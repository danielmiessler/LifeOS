/**
 * Attest — is this install's system payload the release it says it is?
 *
 * Fresh installs are expensive for contributors to reproduce on (public
 * discussion #1847, @garthsch). Attesting is cheap: fetch the release tarball
 * for the installed version, render the identity placeholders the way the
 * installer did, and byte-compare the system-owned trees. The answer is
 * `unmodified`, `modified` with the diverging files, or `unattested` with the
 * reason. It never says `unmodified` from anything but the compare.
 */

import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { detectDevTree, substituteTree, type TemplateVars } from "./InstallEngine";
import { configTomlPath, SYSTEM_TREES } from "./Redact";
import { CORE_SKILLS } from "./CoreSkills";
import { availableSkills, commandsForSkills, placedSkills, planSkills } from "./SkillSelection";
import { optInNotInstalled, resolveIdentityVars } from "./OverlaySystem";

export { SYSTEM_TREES };
const SKIP = new Set(["node_modules", ".git", ".next", "dist", "out"]);
/** Rewritten by `bun install` on every install/update; never a user modification. */
const SKIP_FILES = new Set(["bun.lock", "bun.lockb", "package-lock.json", "yarn.lock", ".DS_Store"]);
/** On an install this dir holds only the bootstrap; in the release it holds the whole payload. Never comparable. */
const BOOTSTRAP_DIR = join("skills", "LifeOS", "install");

export interface Attestation {
  status: "unmodified" | "modified" | "unattested";
  reason?: string;
  reference?: string;
  compared: number;
  modified: string[];
  missing: number;
}

export function installedVersion(lifeosDir: string): string | null {
  const p = join(lifeosDir, "VERSION");
  if (!existsSync(p)) return null;
  const v = readFileSync(p, "utf8").trim();
  // Four-level Major.Minor.Feature.Patch, or a legacy three-level value (LIFEOS/TOOLS/Version.ts is not guaranteed on a fresh install, so the shape is inlined).
  return /^\d+\.\d+\.\d+(?:\.\d+)?$/.test(v) ? v : null;
}

function sha256(p: string): string {
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}

function walkFiles(root: string, rel = ""): string[] {
  const dir = join(root, rel);
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const r = rel ? join(rel, e.name) : e.name;
    if (e.isDirectory()) out.push(...walkFiles(root, r));
    else if (e.isFile() && !SKIP_FILES.has(e.name)) out.push(r);
  }
  return out;
}

/**
 * System-owned single files outside the trees, placed by the same path in payload and install (OverlaySystem's
 * SYSTEM_FILES). Compared when the install has them: an absent one is a declined enhancement or a file a fresh install
 * has not overlaid yet, not a modification. CLAUDE.md and the Cortex index policy are left out because the operator and a
 * runtime writer are expected to change them.
 */
export const SYSTEM_SINGLE_FILES: readonly string[] = ["LIFEOS/CONSTITUTION.md", "settings.system.json", "LIFEOS/LIFEOS_StatusLine.sh"];

/** Byte compare of the system trees and single files present in both roots. Extra installed files are the user's business. */
export function compareTrees(installed: string, reference: string): Pick<Attestation, "compared" | "modified" | "missing"> {
  const modified: string[] = [];
  let compared = 0, missing = 0;
  const available = new Set(availableSkills(reference));
  const placed = placedSkills(installed);
  const selected = new Set(placed);
  // Older installs do not have a complete placement receipt. Core is mandatory;
  // optional skills are expected when the install has placed them.
  for (const name of CORE_SKILLS) if (available.has(name)) selected.add(name);
  if (CORE_SKILLS.every((name) => available.has(name))) {
    for (const name of planSkills(reference, "core", { withCore: true, existing: placed }).selected) selected.add(name);
  }
  const commands = commandsForSkills(reference, selected);
  for (const tree of SYSTEM_TREES) {
    // A declined opt-in tree (agents/, commands/) is absent by the user's choice, and the updater never lays it down
    // either, so its files are not missing.
    if (optInNotInstalled(tree, join(installed, tree))) continue;
    for (const rel of walkFiles(join(reference, tree))) {
      if (join(tree, rel).startsWith(BOOTSTRAP_DIR + sep)) continue;
      if (tree === "skills" && available.has(rel.split(sep)[0]) && !selected.has(rel.split(sep)[0])) continue;
      if (tree === "commands" && !commands.has(rel.split(sep).join("/"))) continue;
      const ref = join(reference, tree, rel);
      const inst = join(installed, tree, rel);
      if (!lstatSync(inst, { throwIfNoEntry: false })?.isFile()) { missing++; continue; }
      compared++;
      if (sha256(ref) !== sha256(inst)) modified.push(join(tree, rel));
    }
  }
  for (const rel of SYSTEM_SINGLE_FILES) {
    const ref = join(reference, rel);
    const inst = join(installed, rel);
    if (!existsSync(ref) || !existsSync(inst)) continue;
    compared++;
    if (sha256(ref) !== sha256(inst)) modified.push(rel);
  }
  return { compared, modified, missing };
}

/**
 * The variables the reference payload is rendered with. They come from OverlaySystem.resolveIdentityVars, the one
 * resolver the installer renders with, so attestation cannot drift from it: shipped scaffold names stay tokens
 * (the install left them as tokens too) and the configured principal timezone applies instead of the machine's.
 * The installed version overrides the payload's own marker, which is the release being compared.
 */
export function referenceVars(configRoot: string, reference: string, version: string): TemplateVars {
  // Assembled, never written literally: a literal double-brace token in a shipped .ts is exactly
  // what release gate G23 exists to catch (nothing substitutes code).
  const versionToken = "{{" + "LIFEOS_VERSION" + "}}";
  const ident = resolveIdentityVars(configRoot, reference, configTomlPath(configRoot));
  return { ...ident.vars, [versionToken]: version };
}

/**
 * The release ships as one skill directory with the whole system under its
 * `install/` (`<tag>/LifeOS/install/{hooks,LIFEOS,...}`), so the comparable
 * root is wherever `hooks/` and `LIFEOS/TOOLS/` sit together, not the tarball top.
 */
export function findPayloadRoot(dir: string, depth = 4): string | null {
  if (existsSync(join(dir, "hooks")) && existsSync(join(dir, "LIFEOS", "TOOLS"))) return dir;
  if (depth === 0) return null;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory() || SKIP.has(e.name)) continue;
    const found = findPayloadRoot(join(dir, e.name), depth - 1);
    if (found) return found;
  }
  return null;
}

/** The platform creates this exclusively with permissions limited to its owner. */
export function privateTempDirectory(prefix: string, parent = tmpdir()): string {
  return mkdtempSync(join(parent, prefix));
}

const COMMIT = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;

async function releasePin(repo: string, tag: string, bootstrap: string): Promise<{ commit: string; sha256: string }> {
  const signal = () => AbortSignal.timeout(30_000);
  const recordedPath = join(bootstrap, ".lifeos-release-pin");
  const recorded = lstatSync(recordedPath, { throwIfNoEntry: false });
  if (recorded) {
    if (!recorded.isFile() || (recorded.mode & 0o077) || (process.getuid && recorded.uid !== process.getuid())) {
      throw new Error("Bootstrap release pin must be an owner-only regular file");
    }
    const [source, version, sha256, commit] = readFileSync(recordedPath, "utf8").trim().split(/\s+/);
    if (source === repo && version === tag) {
      if (!SHA256.test(sha256) || !COMMIT.test(commit)) throw new Error("Invalid bootstrap release pin");
      return { commit, sha256 };
    }
  }
  const script = join(bootstrap, "install.sh");
  const stamped = existsSync(script) ? readFileSync(script, "utf8").match(/LIFEOS_DIGEST_URL="\$\{LIFEOS_DIGEST_URL:-([^}]+)\}"/)?.[1] : undefined;
  const base = process.env.LIFEOS_DIGEST_URL || stamped;
  // By shape, never the literal: the release export rewrites that literal to the real host, which made the shipped
  // guard refuse every real base (install.sh fetch_digest_record checks the same way).
  if (!base?.startsWith("https://") || /[<>]/.test(base)) throw new Error("No trusted release digest source is configured");
  const record = await fetch(base.replace(/\/+$/, "") + "/" + tag + ".sha256", { signal: signal() });
  if (!record.ok) throw new Error("Trusted release digest unavailable (HTTP " + record.status + ")");
  const [sha256, commit, extra] = (await record.text()).trim().split(/\s+/);
  if (extra || !SHA256.test(sha256) || !COMMIT.test(commit)) throw new Error("Invalid trusted release digest record");
  const resolved = await fetch("https://api.github.com/repos/" + repo + "/commits/" + tag, {
    headers: { Accept: "application/vnd.github.sha" }, signal: signal(),
  });
  if (!resolved.ok || (await resolved.text()).trim() !== commit) throw new Error("GitHub tag and trusted release commit disagree");
  return { commit, sha256 };
}

function runTar(work: string, ...flags: string[]) {
  const env = { ...process.env };
  delete env.TAR_OPTIONS;
  return spawnSync("tar", [...flags, "ref.tgz"], {
    cwd: work, env, encoding: "utf8", timeout: 120_000, maxBuffer: 16 * 1024 * 1024,
  });
}

function archiveProblem(work: string): string | null {
  const names = runTar(work, "-tzf");
  const entries = runTar(work, "-tvzf");
  if (names.status !== 0 || entries.status !== 0 || names.stderr || entries.stderr) return "Could not validate the release archive";
  const paths = names.stdout.trimEnd().split("\n");
  const rows = entries.stdout.trimEnd().split("\n");
  if (paths.length !== rows.length || rows.some((row) => !/^[-d]/.test(row))) return "Unexpected archive entry type";
  if (paths.some((name) => {
    const parts = name.replace(/\/$/, "").split("/");
    return /[\\\x00-\x1f]/.test(name) || /^[A-Za-z]:/.test(name) || parts.some((part) => !part || part === "." || part === "..");
  })) return "Unsafe archive path";
  return null;
}

export async function attest(repo: string, configRoot: string, lifeosDir: string): Promise<Attestation> {
  const none = (reason: string): Attestation => ({ status: "unattested", reason, compared: 0, modified: [], missing: 0 });
  if (detectDevTree(configRoot)) return none("this is the LifeOS source tree, not an install");
  const version = installedVersion(lifeosDir);
  if (!version) return none("no LIFEOS/VERSION marker on this install");
  if (repo === "OWNER/REPO" || !REPO.test(repo)) return none("no valid release repo configured (set LIFEOS_REPO)");
  const tag = "v" + version;
  const work = privateTempDirectory("lifeos-attest-");
  try {
    const pin = await releasePin(repo, tag, join(configRoot, "skills", "LifeOS", "install"));
    const url = "https://codeload.github.com/" + repo + "/tar.gz/" + pin.commit;
    const res = await fetch(url, { signal: AbortSignal.timeout(90_000) });
    if (!res.ok) return none("Pinned release archive unavailable (HTTP " + res.status + ")");
    const tarball = join(work, "ref.tgz");
    writeFileSync(tarball, new Uint8Array(await res.arrayBuffer()), { flag: "wx", mode: 0o600 });
    if (sha256(tarball) !== pin.sha256) return none("Release archive does not match the trusted digest");
    const problem = archiveProblem(work);
    if (problem) return none(problem);
    // GNU tar treats an absolute Windows drive-letter archive path as a remote host.
    const x = runTar(work, "--no-same-owner", "--no-same-permissions", "-xzf");
    if (x.status !== 0) return none(`could not extract ${tag}: ${(x.stderr ?? "").trim().slice(0, 200)}`);
    const rootName = readdirSync(work).find((n) => n !== "ref.tgz" && statSync(join(work, n)).isDirectory());
    if (!rootName) return none("tarball had no root directory");
    const reference = findPayloadRoot(join(work, rootName));
    if (!reference) return none(`no system payload (hooks/ + LIFEOS/TOOLS/) found in ${tag}`);
    // The install renders identity placeholders into the payload; render the reference the same way.
    substituteTree(reference, referenceVars(configRoot, reference, version));
    const cmp = compareTrees(configRoot, reference);
    if (cmp.compared === 0) return none(`no system files to compare against ${repo}@${tag}`);
    return { status: attestationStatus(cmp), reference: `${repo}@${tag}`, ...cmp };
  } catch (e) {
    return none(`network: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** A file the release ships but the install lacks is a difference too: only zero modified and zero missing attests unmodified. */
export function attestationStatus(cmp: Pick<Attestation, "modified" | "missing">): "modified" | "unmodified" {
  return cmp.modified.length || cmp.missing ? "modified" : "unmodified";
}

export function attestationLine(a: Attestation | null): string {
  if (!a) return "attestation: not run";
  if (a.status === "unmodified") return `attestation: unmodified (${a.compared} system files match ${a.reference})`;
  if (a.status === "modified") {
    const list = a.modified.slice(0, 40).map((f) => `  - ${f}`).join("\n");
    const more = a.modified.length > 40 ? `\n  - …and ${a.modified.length - 40} more` : "";
    const missing = a.missing ? ` · ${a.missing} system file(s) missing` : "";
    // Public issue #2485 (@jackmaninov): the list is the modified files, so it carries its own label. A bare colon
    // after the missing count read as though the list named the missing files.
    return `attestation: ${a.modified.length} system file(s) differ from ${a.reference}${missing}${a.modified.length ? "\ndiffering files:\n" + list + more : ""}`;
  }
  return `attestation: unattested (${a.reason})`;
}
