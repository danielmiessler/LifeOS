/**
 * Versions: every render of a composition is a version we can list, compare and restore (ISA.md F1–F3).
 *
 * The seam already writes one Replay `render` row per encode naming the composition dir and its digest
 * (lib/RenderProvenance.ts). This file keeps what that digest names, so the version can be rebuilt later:
 *
 *   <store>/pieces/<sha[0:2]>/<sha256>   each composition file's bytes, once, cloned (APFS) where possible
 *   <store>/manifests/<digest>.json      {"digest", "files": [[relative path, sha256, bytes], …]}
 *   <store>/saves.jsonl                  checkpoints kept without a render: {ts, project, digest, note}
 *
 * A project's versions are computed, never stored: its render rows in Replay plus its saves, numbered v1..vN by the
 * first time each digest appeared. The store is $LIFEOS_VIDEO_VERSIONS_DIR (default ~/VideoVersions) and
 * is refused inside any git repo or the config tree. Plain files throughout: a manifest is JSON, a piece is the
 * original bytes, readable without this tool.
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { invariant } from "../Invariant";
import { getClaudeDir } from "../Paths";
import { COMPOSITION_FILE_CAP, compositionFiles, digestOfPairs, fileSha256, isCompositionPath } from "../lib/RenderProvenance";

export type ManifestEntry = [path: string, sha256: string, bytes: number];
export interface Manifest { digest: string; files: ManifestEntry[] }
export interface Save { ts: string; project: string; digest: string; note?: string }
/** A render row as versions reads it (quality.ts rendersOfComposition). */
export interface RenderRow { ts: string; sha256: string; artifact: string; composition?: string; composition_digest?: string }
export interface Version {
  n: number;
  digest: string;
  /** When this state first appeared. */
  ts: string;
  /** Every render and save of this state, oldest first. */
  events: { ts: string; kind: "render" | "save"; output?: string; note?: string }[];
  /** True when the manifest and every piece are in the store, so the version can be restored. */
  kept: boolean;
}

const SHA256 = /^[0-9a-f]{64}$/;

export class VersionError extends Error { constructor(message: string) { super(message); this.name = "VersionError"; } }

// ─────────────────────────────────────────────────────────────── store

/** Dereference symlinks; for a path that does not exist yet, dereference its nearest existing ancestor and keep the rest. */
export function canonical(p: string): string {
  const abs = resolve(p);
  try { return realpathSync(abs); } catch { /* not there yet */ }
  let head = abs;
  while (!existsSync(head) && dirname(head) !== head) head = dirname(head);
  try { return join(realpathSync(head), relative(head, abs)); } catch { return abs; }
}

/** The nearest dir at or above `dir` that is a git repo: a `.git` entry, or a bare repo (HEAD, objects/ and refs/). */
function gitRepoAncestor(dir: string): string | undefined {
  for (let d = canonical(dir); ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return d;
    if (existsSync(join(d, "HEAD")) && existsSync(join(d, "objects")) && existsSync(join(d, "refs"))) return d;
    if (dirname(d) === d) return undefined;
  }
}

const inside = (child: string, parent: string) => child === parent || child.startsWith(parent + sep);

/** Under `bun test` with no store set, one temp store per process, so a fixture render never lands in the live store (Replay's test arm, record.ts). */
let testStore: string | null = null;
const testArm = (env: NodeJS.ProcessEnv) => env.NODE_ENV === "test" && !env.LIFEOS_VIDEO_VERSIONS_DIR?.trim();

/** The store root, made on first use. Throws VersionError when it would sit inside a git repo or the config tree (ISC-6). */
export function storeRoot(env: NodeJS.ProcessEnv = process.env): string {
  if (testArm(env)) testStore ??= mkdtempSync(join(tmpdir(), "hf-versions-test-"));
  const raw = (testArm(env) ? testStore : null) ?? (env.LIFEOS_VIDEO_VERSIONS_DIR?.trim() || join(homedir(), "VideoVersions"));
  const root = canonical(raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw);
  for (const forbidden of [getClaudeDir(), join(homedir(), ".config", "LIFEOS")].map(canonical)) {
    if (inside(root, forbidden)) throw new VersionError(`the version store ${root} is inside ${forbidden}; set LIFEOS_VIDEO_VERSIONS_DIR to a folder outside the config tree`);
  }
  const repo = gitRepoAncestor(root);
  if (repo) throw new VersionError(`the version store ${root} is inside the git repo ${repo}; set LIFEOS_VIDEO_VERSIONS_DIR to a folder outside every git repo`);
  for (const d of ["pieces", "manifests", "tmp"]) {
    const sub = join(root, d);
    mkdirSync(sub, { recursive: true });
    // A symlinked subdir would send pieces, manifests or tmp files outside the checked root.
    if (lstatSync(sub).isSymbolicLink() || canonical(sub) !== sub) throw new VersionError(`the version store's ${d}/ resolves outside ${root}; it must be a plain directory`);
  }
  return root;
}

export const piecePath = (root: string, sha: string) => join(root, "pieces", sha.slice(0, 2), sha);
export const manifestPath = (root: string, digest: string) => join(root, "manifests", `${digest}.json`);
const tmpName = (root: string) => join(root, "tmp", `${process.pid}-${randomBytes(6).toString("hex")}`);

/** Clone where the filesystem can (APFS clonefile shares the blocks), else copy (ISC-4). */
function cloneFile(src: string, dst: string): void {
  copyFileSync(src, dst, constants.COPYFILE_FICLONE);
}

/**
 * Keep one file: clone it into tmp, hash the copy (so the piece always hashes to its name, ISC-3), and move it into
 * place only when no piece with that hash exists yet. Returns the sha256, the size and whether a new piece was written.
 */
export function keepPiece(root: string, file: string): { sha256: string; bytes: number; added: boolean } {
  const tmp = tmpName(root);
  try {
    cloneFile(file, tmp);
    const sha256 = fileSha256(tmp), bytes = statSync(tmp).size;
    const dest = piecePath(root, sha256);
    if (existsSync(dest)) return { sha256, bytes, added: false };
    mkdirSync(dirname(dest), { recursive: true });
    invariant(SHA256.test(sha256) && inside(canonical(dest), canonical(join(root, "pieces"))), "a piece is named by its sha256 inside the store's pieces dir");
    renameSync(tmp, dest);
    return { sha256, bytes, added: true };
  } finally {
    rmSync(tmp, { force: true });
  }
}

export interface Kept { digest: string; files: number; added: number; addedBytes: number; manifest: string }

/**
 * Keep a composition's current state as a version: every composition file as a piece, then its manifest. The digest is
 * the same value RenderProvenance.compositionDigest computes for the dir (digestOfPairs), so the render row that names
 * it points at this manifest. Throws VersionError or a filesystem error; the seam's caller logs and carries on (ISC-5).
 */
export function keepComposition(dir: string, root = storeRoot()): Kept {
  const project = canonical(dir);
  invariant(existsSync(join(project, "index.html")), `keepComposition: ${project} has no index.html`);
  if (inside(root, project)) throw new VersionError(`the version store ${root} is inside the project ${project}; it would version itself`);
  const list = compositionFiles(project);
  // A capped walk would keep a partial state: a restore backup missing files it then overwrites, or a version that cannot be rebuilt.
  if (list.length >= COMPOSITION_FILE_CAP) throw new VersionError(`${project} has ${COMPOSITION_FILE_CAP} or more composition files; a version must hold all of them, so none is kept`);
  const files: ManifestEntry[] = [];
  let added = 0, addedBytes = 0;
  for (const f of list) {
    const p = keepPiece(root, f);
    files.push([relative(project, f), p.sha256, p.bytes]);
    if (p.added) { added++; addedBytes += p.bytes; }
  }
  const digest = digestOfPairs(files.map(([p, s]) => [p, s] as const));
  const manifest = manifestPath(root, digest);
  if (!existsSync(manifest)) {
    const tmp = tmpName(root);
    try {
      writeFileSync(tmp, JSON.stringify({ digest, files } satisfies Manifest) + "\n");
      renameSync(tmp, manifest);
    } finally { rmSync(tmp, { force: true }); }
  }
  return { digest, files: files.length, added, addedBytes, manifest };
}

export function readManifest(root: string, digest: string): Manifest | null {
  const p = manifestPath(root, digest);
  if (!SHA256.test(digest) || !existsSync(p)) return null;
  const m = JSON.parse(readFileSync(p, "utf8")) as Manifest;
  invariant(m.digest === digest && Array.isArray(m.files), `${p} is not the manifest of ${digest}`);
  return m;
}

/** True when the manifest and every piece it names are in the store. */
export function isKept(root: string, digest: string): boolean {
  const m = readManifest(root, digest);
  return !!m && m.files.every(([, sha]) => existsSync(piecePath(root, sha)));
}

// ─────────────────────────────────────────────────────────────── saves and listing

export function readSaves(root: string): Save[] {
  const p = join(root, "saves.jsonl");
  if (!existsSync(p)) return [];
  const out: Save[] = [];
  for (const line of readFileSync(p, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { const s = JSON.parse(line) as Save; if (s.project && SHA256.test(s.digest) && s.ts) out.push(s); } catch { /* a torn line is skipped */ }
  }
  return out;
}

/** Keep the current state as a version without rendering (ISC-9). */
export function save(dir: string, note?: string, root = storeRoot()): Kept & { project: string } {
  const project = canonical(dir);
  const kept = keepComposition(project, root);
  const row: Save = { ts: new Date().toISOString(), project, digest: kept.digest, ...(note?.trim() ? { note: note.trim().replace(/\s+/g, " ").slice(0, 500) } : {}) };
  const journal = join(root, "saves.jsonl");
  // A torn last line (a crash mid-append) must not swallow this row: start it on a fresh line.
  let lead = "";
  if (existsSync(journal) && statSync(journal).size > 0) {
    const fd = openSync(journal, "r");
    try { const b = Buffer.alloc(1); readSync(fd, b, 0, 1, statSync(journal).size - 1); if (b[0] !== 0x0a) lead = "\n"; } finally { closeSync(fd); }
  }
  appendFileSync(journal, lead + JSON.stringify(row) + "\n");
  return { ...kept, project };
}

/** The Replay render rows naming this composition, newest first. Loaded lazily so importing this file costs no record load. */
export async function rendersOf(project: string): Promise<RenderRow[]> {
  const { rendersOfComposition } = await import("../../REPLAY/lib/quality.ts");
  return rendersOfComposition(project, 5000);
}

/**
 * Number a project's versions: every render row and save of it, oldest first, grouped by digest in order of first
 * appearance (ISC-7). Pure over its inputs; `kept` is read from the store.
 */
export function numberVersions(project: string, renders: RenderRow[], saves: Save[], root: string | null): Version[] {
  type Ev = { ts: string; digest: string; kind: "render" | "save"; output?: string; note?: string };
  const events: Ev[] = [
    ...renders.filter((r) => r.composition_digest && SHA256.test(r.composition_digest)).map((r): Ev => ({ ts: r.ts, digest: r.composition_digest!, kind: "render", output: r.artifact })),
    ...saves.filter((s) => s.project === project).map((s): Ev => ({ ts: s.ts, digest: s.digest, kind: "save", note: s.note })),
  ].sort((a, b) => a.ts.localeCompare(b.ts));
  const byDigest = new Map<string, Version>();
  for (const e of events) {
    let v = byDigest.get(e.digest);
    if (!v) { v = { n: byDigest.size + 1, digest: e.digest, ts: e.ts, events: [], kept: false }; byDigest.set(e.digest, v); }
    v.events.push({ ts: e.ts, kind: e.kind, ...(e.output ? { output: e.output } : {}), ...(e.note ? { note: e.note } : {}) });
  }
  const list = [...byDigest.values()];
  if (root) for (const v of list) v.kept = isKept(root, v.digest);
  return list;
}

export async function listVersions(dir: string, root = storeRoot()): Promise<Version[]> {
  const project = canonical(dir);
  return numberVersions(project, await rendersOf(project), readSaves(root), root);
}

/** The digest a version spec names: `vN`, `now` (the dir's current state, kept on the way), or a digest prefix of 6+ hex. */
export async function resolveSpec(dir: string, spec: string, root = storeRoot(), versions?: Version[]): Promise<string> {
  const s = spec.trim().toLowerCase();
  if (s === "now") return keepComposition(dir, root).digest;
  const list = versions ?? await listVersions(dir, root);
  const vn = /^v(\d+)$/.exec(s);
  if (vn) {
    const v = list.find((x) => x.n === Number(vn[1]));
    if (!v) throw new VersionError(`${canonical(dir)} has no ${s} (it has ${list.length} version${list.length === 1 ? "" : "s"})`);
    return v.digest;
  }
  if (!/^[0-9a-f]{6,64}$/.test(s)) throw new VersionError(`"${spec}" is not a version: use vN, now, or a digest prefix of at least 6 hex characters`);
  const hits = new Set(list.filter((v) => v.digest.startsWith(s)).map((v) => v.digest));
  if (hits.size === 0) for (const f of readdirSync(join(root, "manifests"))) if (f.startsWith(s) && f.endsWith(".json")) hits.add(f.slice(0, -5));
  if (hits.size !== 1) throw new VersionError(hits.size ? `digest prefix ${s} is ambiguous (${hits.size} versions)` : `no version with digest prefix ${s}`);
  return [...hits][0]!;
}

// ─────────────────────────────────────────────────────────────── diff and restore

export interface Diff { added: string[]; removed: string[]; changed: string[]; same: number }

export function diffManifests(a: Manifest, b: Manifest): Diff {
  const ma = new Map(a.files.map(([p, s]) => [p, s])), mb = new Map(b.files.map(([p, s]) => [p, s]));
  const out: Diff = { added: [], removed: [], changed: [], same: 0 };
  for (const [p, s] of mb) { if (!ma.has(p)) out.added.push(p); else if (ma.get(p) !== s) out.changed.push(p); else out.same++; }
  for (const p of ma.keys()) if (!mb.has(p)) out.removed.push(p);
  return out;
}

export function needManifest(root: string, digest: string): Manifest {
  const m = readManifest(root, digest);
  if (!m) throw new VersionError(`version ${digest.slice(0, 12)} is not kept: it was rendered before versions were kept, or its manifest was removed`);
  return m;
}

/**
 * Why a manifest entry may not be written into `project`, or null. The path must be one compositionFiles could return
 * (so the pre-restore save covers whatever is there now), no existing component of it may be a symlink (a symlinked
 * dir would send the write somewhere the save never read), an existing destination must be a regular file, and the
 * piece must be in the store with the size and sha256 the manifest names.
 */
export function entryProblem(root: string, project: string, [rel, sha, bytes]: ManifestEntry, checkPiece = true): string | null {
  if (typeof rel !== "string" || !isCompositionPath(rel)) return `${JSON.stringify(rel)} is not a composition path inside the project`;
  if (typeof sha !== "string" || !SHA256.test(sha)) return `${rel}: ${JSON.stringify(sha)} is not a sha256`;
  let at = project;
  for (const part of rel.split("/")) {
    at = join(at, part);
    if (!existsSync(at) && !isSymlink(at)) break;
    if (isSymlink(at)) return `${rel}: ${relative(project, at)} is a symlink; restore never writes through one`;
  }
  const t = join(project, rel);
  if (existsSync(t) && !statSync(t).isFile()) return `${rel}: the destination exists and is not a file`;
  if (!checkPiece) return null;
  const piece = piecePath(root, sha);
  if (!existsSync(piece)) return `${rel}: its piece ${sha.slice(0, 12)} is missing`;
  if (typeof bytes === "number" && statSync(piece).size !== bytes) return `${rel}: its piece ${sha.slice(0, 12)} is ${statSync(piece).size} bytes, the manifest says ${bytes}`;
  if (fileSha256(piece) !== sha) return `${rel}: its piece ${sha.slice(0, 12)} no longer hashes to its name (corrupt)`;
  return null;
}
function isSymlink(p: string): boolean { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } }

/** True when a file's first 8 KB hold no NUL byte: a text file, which --patch can diff line by line. */
export function isText(path: string): boolean {
  const fd = openSync(path, "r");
  try { const buf = Buffer.alloc(8192); const n = readSync(fd, buf, 0, buf.length, 0); return !buf.subarray(0, n).includes(0); } finally { closeSync(fd); }
}

export interface RestoreResult { restored: string[]; leftInPlace: string[]; removed: string[]; savedAs: string; from: string; digest: string }

/**
 * Write a version's files into `dir` (ISC-10). The current state is kept first as a save noted "before restore of …",
 * so nothing is lost. `paths` restores only those files; otherwise every file of the version is written, files the
 * version lacks are reported, and `exact` removes them. Every piece is checked before anything is written (ISC-11).
 */
export function restore(dir: string, digest: string, o: { paths?: string[]; exact?: boolean; label?: string; root?: string } = {}): RestoreResult {
  const root = o.root ?? storeRoot();
  const project = canonical(dir);
  invariant(existsSync(join(project, "index.html")), `restore: ${project} has no index.html`);
  const m = needManifest(root, digest);
  const byPath = new Map(m.files.map((e) => [e[0], e]));
  const wanted = o.paths?.length ? o.paths.map((p) => {
    const rel = relative(project, resolve(project, p));
    const e = byPath.get(rel);
    if (!e) throw new VersionError(`${rel} is not in version ${digest.slice(0, 12)}`);
    return e;
  }) : m.files;
  // Every entry is checked (path, symlinks, piece presence, size and hash) before the save and before any write (ISC-11).
  const problems = wanted.map((e) => entryProblem(root, project, e)).filter((p): p is string => !!p);
  if (problems.length) throw new VersionError(`version ${digest.slice(0, 12)} cannot be restored, nothing was written: ${problems.length} problem(s): ${problems.slice(0, 5).join("; ")}`);
  const before = save(project, `before restore of ${o.label ?? digest.slice(0, 12)}`, root);
  const restored: string[] = [];
  for (const [rel, sha] of wanted) {
    const t = join(project, rel);
    mkdirSync(dirname(t), { recursive: true });
    const tmp = `${t}.restore-${randomBytes(4).toString("hex")}`;
    cloneFile(piecePath(root, sha), tmp);
    renameSync(tmp, t);
    restored.push(rel);
  }
  const leftInPlace: string[] = [], removed: string[] = [];
  if (!o.paths?.length) {
    for (const f of compositionFiles(project)) {
      const rel = relative(project, f);
      if (byPath.has(rel)) continue;
      if (o.exact) { rmSync(f); removed.push(rel); } else leftInPlace.push(rel);
    }
  }
  return { restored, leftInPlace, removed, savedAs: before.digest, from: project, digest };
}
