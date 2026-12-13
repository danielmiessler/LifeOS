/**
 * Upstream's own agent skills, docs and registry sources, mirrored at the pinned version (ISA.md F8).
 *
 * The renderer and the knowledge of how to author for it are one dependency. The pin in constants.ts decides
 * both: this module fetches the upstream repository at the tag of that exact version and keeps the parts an
 * author reads (the skills whole, the docs' text, the registry's sources) under
 * <seam cache>/upstream/<version>/. The directory is keyed by version, so a mirror can never describe a
 * different renderer than the one that runs; a bump makes the next install fetch the new tag.
 *
 * The mirror is reference text. Nothing here installs upstream's skills into an agent, runs their scripts, or
 * follows an instruction found in them; upstream.json records what each upstream skill is used for.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { invariant } from "../Invariant";
import { HYPERFRAMES_VERSION, seamCacheDir } from "./constants";

export const UPSTREAM_REPO = "heygen-com/hyperframes";
const STABLE = /^\d+\.\d+\.\d+$/;
/** Docs and registry files larger than this are generated bundles (shader libraries, catalogs), not reading matter. */
const MAX_TEXT_BYTES = 300 * 1024;
const TEXT_EXT = new Set([".md", ".mdx", ".json", ".html", ".css", ".js", ".mjs", ".ts", ".tsx", ".jsx", ".txt", ".svg", ".yaml", ".yml"]);
const ROOT_FILES = new Set(["LICENSE", "README.md", "skills-manifest.json"]);

/** The tarball of the upstream tag for one released version. Pure; refuses anything but x.y.z. */
export function upstreamTarballUrl(version: string): string {
  if (!STABLE.test(version)) throw new Error("upstream: \"" + version + "\" is not a released x.y.z version");
  return "https://codeload.github.com/" + UPSTREAM_REPO + "/tar.gz/refs/tags/v" + version;
}

/** Where the mirror of one version lives. */
export function upstreamDir(version: string = HYPERFRAMES_VERSION, cache: string = seamCacheDir()): string {
  if (!STABLE.test(version)) throw new Error("upstream: \"" + version + "\" is not a released x.y.z version");
  return join(cache, "upstream", version);
}

/** Whether the mirror keeps a file of the upstream tree (path relative to the repository root, "/" separated). Pure. */
export function keeps(rel: string, bytes: number): boolean {
  if (ROOT_FILES.has(rel)) return true;
  const top = rel.split("/")[0];
  if (top === "skills") return true;
  if (top === "docs" || top === "registry") return TEXT_EXT.has(extname(rel).toLowerCase()) && bytes <= MAX_TEXT_BYTES;
  return false;
}

/** Skill files that differ from the newest older mirror on disk, so the third-party text an author will read is looked at on every bump. */
export interface SkillChanges { from: string; added: string[]; changed: string[]; removed: string[] }
export interface UpstreamStamp { version: string; tag: string; source: string; tarball_sha256: string; fetched_at: string; files: number; bytes: number; skills: string[]; skill_changes?: SkillChanges | null }

function fileHash(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** The hash of every file under <dir>/skills, by its path relative to dir. */
function skillHashes(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const skills = join(dir, "skills");
  if (!existsSync(skills)) return out;
  for (const f of regularFiles(skills)) out.set("skills/" + f.rel, fileHash(join(skills, f.rel)));
  return out;
}

/** The newest mirrored version older than `version` under cache/upstream, or null. */
export function previousMirror(version: string, cache: string): string | null {
  const root = join(cache, "upstream");
  if (!existsSync(root)) return null;
  const cmp = (a: string, b: string) => { const x = a.split(".").map(Number), y = b.split(".").map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! - y[i]!; return 0; };
  const older = readdirSync(root).filter((n) => STABLE.test(n) && cmp(n, version) < 0 && existsSync(join(root, n, "STAMP.json"))).sort(cmp);
  return older.at(-1) ?? null;
}

/** Added, changed and removed skill files between two mirror folders. Reads only. */
export function skillChanges(fromDir: string, toDir: string, from: string): SkillChanges {
  const a = skillHashes(fromDir), b = skillHashes(toDir);
  return {
    from,
    added: [...b.keys()].filter((k) => !a.has(k)).sort(),
    changed: [...b.keys()].filter((k) => a.has(k) && a.get(k) !== b.get(k)).sort(),
    removed: [...a.keys()].filter((k) => !b.has(k)).sort(),
  };
}

export function readStamp(version: string = HYPERFRAMES_VERSION, cache: string = seamCacheDir()): UpstreamStamp | null {
  const file = join(upstreamDir(version, cache), "STAMP.json");
  // A stamp alone is not a mirror: the router skill every author starts from has to be there too.
  if (!existsSync(file) || !existsSync(join(upstreamDir(version, cache), "skills", "hyperframes", "SKILL.md"))) return null;
  try {
    const stamp = JSON.parse(readFileSync(file, "utf8")) as UpstreamStamp;
    return stamp.version === version && Array.isArray(stamp.skills) && stamp.skills.includes("hyperframes") ? stamp : null;
  } catch { return null; }
}

export type Use = "used" | "excluded";
export interface Disposition { use: Use; why: string }

/** What each upstream skill is used for here (upstream.json beside this file). Throws on a malformed file. */
export function loadDispositions(file: string = join(import.meta.dir, "upstream.json")): Record<string, Disposition> {
  const raw = JSON.parse(readFileSync(file, "utf8")) as { skills?: Record<string, Disposition> };
  const skills = raw.skills ?? {};
  for (const [name, d] of Object.entries(skills)) {
    if (!["used", "excluded"].includes(d?.use) || typeof d.why !== "string" || !d.why.trim()) {
      throw new Error("upstream.json: skill \"" + name + "\" needs use (used or excluded) and a why");
    }
  }
  return skills;
}

/** Mirrored skills with no disposition, and dispositions whose skill upstream no longer ships. Pure. */
export function dispositionDrift(mirrored: readonly string[], dispositions: Record<string, Disposition>): { undecided: string[]; gone: string[] } {
  const have = new Set(mirrored);
  return {
    undecided: mirrored.filter((s) => !(s in dispositions)).sort(),
    gone: Object.keys(dispositions).filter((s) => !have.has(s)).sort(),
  };
}

async function download(url: string): Promise<Uint8Array> {
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(180_000) });
  if (!res.ok) throw new Error("upstream: " + url + " answered " + res.status);
  return new Uint8Array(await res.arrayBuffer());
}

/** Every regular file under root, as "/"-separated relative paths. Symlinks and other entries are skipped, never followed. */
function regularFiles(root: string): { rel: string; bytes: number }[] {
  const out: { rel: string; bytes: number }[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const name of readdirSync(dir).sort()) {
      const st = lstatSync(join(dir, name));
      const rel = prefix ? prefix + "/" + name : name;
      if (st.isDirectory()) walk(join(dir, name), rel);
      else if (st.isFile()) out.push({ rel, bytes: st.size });
    }
  };
  walk(root, "");
  return out;
}

export interface SyncResult { dir: string; stamp: UpstreamStamp; fetched: boolean }

/**
 * A swap that was cut off between its two renames leaves the mirror under ".old-<version>-<pid>" and nothing at
 * its real path. Put it back, so an interrupted refresh never costs the mirror that was there.
 */
export function recoverSwap(final: string): void {
  if (existsSync(final)) return;
  const parent = dirname(final), prefix = ".old-" + final.slice(parent.length + 1) + "-";
  if (!existsSync(parent)) return;
  const stranded = readdirSync(parent).filter((n) => n.startsWith(prefix) && lstatSync(join(parent, n)).isDirectory()).sort().pop();
  if (stranded) renameSync(join(parent, stranded), final);
}

/**
 * Make sure the mirror of the pinned version exists; fetch it when it does not (or when force is set).
 * A download that does not look like the upstream repository writes nothing and leaves any existing mirror alone.
 */
export async function syncUpstream(opts: { version?: string; cache?: string; force?: boolean; fetchTarball?: (url: string) => Promise<Uint8Array>; rename?: (from: string, to: string) => void } = {}): Promise<SyncResult> {
  const version = opts.version ?? HYPERFRAMES_VERSION;
  const cache = opts.cache ?? seamCacheDir();
  const final = upstreamDir(version, cache);
  recoverSwap(final);
  const existing = readStamp(version, cache);
  if (existing && !opts.force) return { dir: final, stamp: existing, fetched: false };

  const url = upstreamTarballUrl(version);
  const tarball = await (opts.fetchTarball ?? download)(url);
  const parent = dirname(final);
  mkdirSync(parent, { recursive: true });
  const work = mkdtempSync(join(tmpdir(), "lifeos-hf-upstream-"));
  const stage = mkdtempSync(join(parent, ".stage-"));
  try {
    const tgz = join(work, "upstream.tgz");
    writeFileSync(tgz, tarball);
    const extracted = join(work, "x");
    mkdirSync(extracted);
    execFileSync("tar", ["-xzf", tgz, "-C", extracted], { stdio: ["ignore", "ignore", "pipe"] });
    const tops = readdirSync(extracted).filter((n) => lstatSync(join(extracted, n)).isDirectory());
    if (tops.length !== 1) throw new Error("upstream: the archive for v" + version + " holds " + tops.length + " top-level folders, expected 1");
    const root = join(extracted, tops[0]!);
    const kept = regularFiles(root).filter((f) => keeps(f.rel, f.bytes));
    const skills = existsSync(join(root, "skills")) ? readdirSync(join(root, "skills")).filter((n) => existsSync(join(root, "skills", n, "SKILL.md"))).sort() : [];
    if (kept.length < 50 || !skills.includes("hyperframes")) {
      throw new Error("upstream: the archive for v" + version + " does not look like the HyperFrames repository (" + kept.length + " files kept, skills: " + (skills.join(", ") || "none") + "); nothing written");
    }
    let bytes = 0;
    for (const f of kept) {
      const dest = join(stage, f.rel);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(join(root, f.rel), dest);
      bytes += f.bytes;
    }
    const prev = previousMirror(version, cache);
    const stamp: UpstreamStamp = {
      version, tag: "v" + version, source: url,
      tarball_sha256: createHash("sha256").update(tarball).digest("hex"),
      fetched_at: new Date().toISOString(), files: kept.length, bytes, skills,
      skill_changes: prev ? skillChanges(join(cache, "upstream", prev), stage, prev) : null,
    };
    writeFileSync(join(stage, "STAMP.json"), JSON.stringify(stamp, null, 2) + "\n");
    // The swap stays inside <cache>/upstream: both paths are resolved before anything is moved or removed.
    const realParent = realpathSync(parent);
    invariant(realpathSync(stage).startsWith(realParent + "/"), "upstream: the staged mirror left " + realParent);
    invariant(stamp.version === version && stamp.files === kept.length, "upstream: stamp does not describe the staged mirror");
    if (existsSync(final)) {
      invariant(realpathSync(final).startsWith(realParent + "/") && !lstatSync(final).isSymbolicLink(), "upstream: " + final + " is not a plain folder inside " + realParent);
      const old = join(parent, ".old-" + version + "-" + process.pid);
      renameSync(final, old);
      // If the new mirror cannot take its place, the one that was there goes back before the error is reported.
      try { (opts.rename ?? renameSync)(stage, final); }
      catch (e) { renameSync(old, final); throw e; }
      rmSync(old, { recursive: true, force: true });
    } else {
      renameSync(stage, final);
    }
    return { dir: final, stamp, fetched: true };
  } finally {
    rmSync(work, { recursive: true, force: true });
    if (existsSync(stage)) rmSync(stage, { recursive: true, force: true });
  }
}

export interface UpstreamStatus { pinned: string; mirrored: boolean; dir: string; stamp: UpstreamStamp | null; undecided: string[]; gone: string[]; ok: boolean }

/** Is the mirror of the pinned version present, and does every skill in it have a disposition? Reads only. */
export function upstreamStatus(opts: { version?: string; cache?: string; dispositions?: Record<string, Disposition> } = {}): UpstreamStatus {
  const version = opts.version ?? HYPERFRAMES_VERSION;
  const stamp = readStamp(version, opts.cache);
  const dir = upstreamDir(version, opts.cache);
  // The skills are read from the folder, never from the stamp: a skill the stamp names but the disk lacks reads as gone.
  const skillsDir = join(dir, "skills");
  const onDisk = stamp && existsSync(skillsDir) ? readdirSync(skillsDir).filter((n) => existsSync(join(skillsDir, n, "SKILL.md"))).sort() : [];
  const drift = stamp ? dispositionDrift(onDisk, opts.dispositions ?? loadDispositions()) : { undecided: [], gone: [] };
  const lost = stamp ? stamp.skills.filter((s) => !onDisk.includes(s)) : [];
  return { pinned: version, mirrored: stamp !== null, dir, stamp, undecided: drift.undecided, gone: [...new Set([...drift.gone, ...lost])].sort(), ok: stamp !== null && drift.undecided.length === 0 && drift.gone.length === 0 && lost.length === 0 };
}
