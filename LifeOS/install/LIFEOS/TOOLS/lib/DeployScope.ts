/**
 * DeployScope — which code a deploy ships, as repo-root pathspecs for Review.ts --target (predeploy-review ISA
 * ISC-52/53, and ISC-94 for a deploy dir git tracks).
 *
 * Generated deploy directories can be Git-ignored and have no diff of their own. Scope the review to the files the
 * target bundles and the files that shape or test it (see deployTarget), so unrelated repository changes stay outside the review.
 *
 * Fails safe: when the config, its entrypoint or a relative import cannot be resolved it returns an error, and the
 * caller reviews the whole repo. Never a smaller set.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";

/** `ships`: the repo files this deploy bundles (the import closure, the deploy dir's configs, the package and lock files above them), so a dirty file outside it can neither ship nor block (ISC-62). */
export type DeployTarget = { root: string; name: string; entry: string; paths: string[]; ships: string[] };
const PACKAGE_FILES = ["package.json", "bun.lock", "bun.lockb", "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "tsconfig.json"];

const SCANNED: Record<string, "ts" | "tsx" | "js" | "jsx"> = { ".ts": "ts", ".mts": "ts", ".cts": "ts", ".tsx": "tsx", ".js": "js", ".mjs": "js", ".cjs": "js", ".jsx": "jsx" };

const git = (cwd: string, args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }); // Large file listings can exceed the default buffer.
/** Every `key: "value"` (TS, JSON) or `key = "value"` (TOML) in a config, the key quoted or bare. */
const literals = (src: string, key: string) => [...src.matchAll(new RegExp(`(?:^|[^\\w"'])["']?${key}["']?\\s*[:=]\\s*["'\`]([^"'\`]+)["'\`]`, "gm"))].map((m) => m[1]!);
/** True when every `key: "value"` is the whole value: the literal is followed by a comma, a closing brace or bracket, or the line's end. */
const wholeLiteral = (src: string, key: string) => literals(src, key).length === [...src.matchAll(new RegExp(`(?:^|[^\\w"'])["']?${key}["']?\\s*[:=]\\s*(["'\`])[^"'\`$]+\\1\\s*(?:[,}\\]]|$)`, "gm"))].length;
const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*(?:\/\/|#).*$/gm, "");
/** Build settings that bring files into the bundle besides the entrypoint's imports; the closure cannot see them. */
const EXTRA_INPUTS = /\b(?:assets|alias|rules|find_additional_modules|base_dir|resolve|build|configPath)\b/;
/** Every file name Vite loads its config from. */
const VITE_CONFIGS = ["vite.config.ts", "vite.config.mts", "vite.config.cts", "vite.config.js", "vite.config.mjs", "vite.config.cjs"];
/** String values are data, never settings: blank every quoted string that is not a key (followed by `:` or `=`), so a
 * value such as a service binding to a Worker named "x-assets" cannot read as the `assets` setting. Keys, bare or quoted,
 * TOML tables and shorthand properties all stay, so a real setting still falls back. */
const blankValues = (src: string) => src.replace(/(["'`])(?:\\.|(?!\1)[^\\\n])*\1(?!\s*[:=])/g, '""');
const setsExtraInputs = (src: string) => EXTRA_INPUTS.test(blankValues(src));

/** The Worker name and entrypoint a deploy dir's own config names, or why the shipped code cannot be read from it. */
function readConfig(dir: string): { name: string; entrypoint: string } | string {
  for (const f of VITE_CONFIGS) {
    const p = join(dir, f);
    if (existsSync(p) && setsExtraInputs(stripComments(readFileSync(p, "utf8")))) return `${f} sets build inputs the import scan cannot follow`;
  }
  for (const f of ["cloudflare.config.ts", "cloudflare.config.mts", "cloudflare.config.js", "wrangler.jsonc", "wrangler.json", "wrangler.toml"]) {
    const p = join(dir, f);
    if (!existsSync(p)) continue;
    let src = stripComments(readFileSync(p, "utf8"));
    if (setsExtraInputs(src)) return `${f} sets build inputs the import scan cannot follow`;
    if (f.endsWith(".toml")) src = src.split(/^\s*\[/m)[0]!; // name and main are top-level keys
    const names = literals(src, "name"), entries = literals(src, f.startsWith("cloudflare.") ? "entrypoint" : "main");
    if (!names[0] || entries.length !== 1) return `${f} names ${!names[0] ? "no worker name" : `${entries.length} entrypoints`}`;
    // A literal that is only the start of an expression ("server/" + name) would scope to the wrong entry.
    if (!wholeLiteral(src, f.startsWith("cloudflare.") ? "entrypoint" : "main")) return `${f} builds its entrypoint in a way the scan cannot read`;
    return { name: names[0], entrypoint: entries[0]! };
  }
  return "no cloudflare.config or wrangler config in the deploy dir";
}

/**
 * Vite copies its public directory into the deploy untouched, so every file there ships (predeploy-review ISC-93).
 * Returns the directory as Vite would read it, relative to the deploy dir: "public" when the config does not set it, the
 * literal it names, and "public" for `publicDir: false` too, since reviewing more is the safe side. No Vite config
 * gives null. Anything else the scan cannot read for certain (a computed value, a spread, a computed key, a re-export,
 * a `root` setting, more than one mention) returns why, and the caller reviews the whole repo.
 */
function vitePublicDir(dir: string): { dir: string | null } | { error: string } {
  const f = VITE_CONFIGS.find((n) => existsSync(join(dir, n)));
  if (!f) return { dir: null };
  const src = stripComments(readFileSync(join(dir, f), "utf8"));
  const keys = blankValues(src);
  if (/\.\.\.|\[[^\]]*\]\s*:|export\s*\*|export\s*\{/.test(keys)) return { error: `${f} builds its config in a way the scan cannot read` };
  if (/["']?\broot["']?\s*:/.test(keys)) return { error: `${f} sets root, which moves the public directory` };
  const mentions = (keys.match(/\bpublicDir\b/g) ?? []).length;
  if (mentions === 0) return { dir: "public" };
  if (mentions > 1) return { error: `${f} names publicDir more than once` };
  if (/["']?\bpublicDir["']?\s*:\s*false\s*(?:[,}]|$)/m.test(src)) return { dir: "public" };
  const m = src.match(/["']?\bpublicDir["']?\s*:\s*(["'`])([^"'`$\\\n]+)\1\s*(?:[,}]|$)/m);
  return m ? { dir: m[2]! } : { error: `${f} sets publicDir to something the scan cannot read` };
}

/** Imports the scan cannot follow: a glob, a URL built from import.meta.url, or a computed import() or require(). */
const OPAQUE_IMPORT = /\b(?:import|require)\s*\(\s*(["'`])[^"'`]*\1\s*\+|import\.meta\.glob|new\s+URL\s*\([^)]*import\.meta\.url|\bimport\s*\(\s*(?![\s"'])(?!`[^`$]*`)|\brequire\s*\(\s*(?![\s"'])(?!`[^`$]*`)/;
/** `@scope/name/sub` → `@scope/name`, `name/sub` → `name`. */
const packageName = (spec: string) => spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/");

/** Every repo file reachable from `entry` by import, as root-relative paths, or the first import that cannot be resolved. */
export function importClosure(root: string, entry: string, dependencies: Set<string> = new Set(), lenient = false): Set<string> | string {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length) {
    const file = queue.pop()!;
    const rel = relative(root, file);
    if (seen.has(rel)) continue;
    seen.add(rel);
    const loader = SCANNED[extname(file)];
    if (!loader) continue;
    let specs: string[];
    const code = readFileSync(file, "utf8");
    // Lenient (a script the deploy runs, never the bundle): an import it cannot follow is skipped, not a fallback.
    if (OPAQUE_IMPORT.test(code) && !lenient) return `${rel} has an import the scan cannot follow (a glob, an import.meta.url URL, or a computed import)`;
    try { specs = new Bun.Transpiler({ loader }).scanImports(code).map((i) => i.path); }
    catch (e) { return `cannot parse ${rel}: ${e instanceof Error ? e.message : String(e)}`; }
    for (const raw of specs) {
      // A bundler query or hash on a local import (Vite's "./font.woff2?inline", "./x.svg?raw") names the same file.
      const local = raw.startsWith(".") || raw.startsWith("/");
      const spec = local ? raw.replace(/[?#].*$/, "") : raw;
      let hit: string;
      try { hit = Bun.resolveSync(spec, dirname(file)); }
      catch {
        // A builtin or a declared package that is not installed here is not repo code; anything else may be an alias into the repo.
        if (!local && (/^[a-z]+:/.test(spec) || isBuiltin(spec) || dependencies.has(packageName(spec)))) continue;
        if (lenient) continue;
        return `cannot resolve "${spec}" from ${rel}`;
      }
      if (!hit.startsWith("/")) continue; // a builtin (node:, cloudflare:)
      const real = realpathSync(hit);
      const r = relative(root, real);
      if (outside(r) || r.split("/").includes("node_modules")) continue;
      queue.push(real);
    }
  }
  return seen;
}

/** A path relative to the repo root that leaves it (a real `..` segment, never a name such as `..shared`). */
const outside = (rel: string) => rel === ".." || rel.startsWith("../") || isAbsolute(rel);
const sha256 = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");

/**
 * A prebuilt deploy dir (Cloudflare's Build Output layout under .cloudflare/output/v0, which `cf deploy --prebuilt`
 * uploads as is) has no entrypoint to scan: the bundle is already compiled. Its build's provenance.json lists every repo
 * file the bundle was compiled from, each with its sha256 (Workflows ISC-592). That list is trusted only when the output
 * tree holds nothing but one Worker's config and its one bundle file, the bundle still hashes to the provenance's
 * bundle_sha256, and every input still hashes to its entry and is tracked (predeploy-review ISC-87). A gap returns why;
 * `stale` marks a bundle that no longer matches the files it was built from, which no review of the tree can stand for
 * (ISC-88).
 */
const OUTPUT = join(".cloudflare", "output");
type Provenance = { name: string; inputs: Set<string> } | { error: string; stale?: true };
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** Every file under a directory, as paths relative to it. */
function filesUnder(dir: string, at = ""): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(dir, at), { withFileTypes: true })) {
    const rel = at ? join(at, e.name) : e.name;
    if (e.isDirectory()) out.push(...filesUnder(dir, rel)); else out.push(rel);
  }
  return out;
}
function readProvenance(dir: string, root: string, tracked: Set<string>): Provenance {
  const worker = join("v0", "workers", "default");
  let prov: unknown, cfg: unknown;
  try {
    prov = JSON.parse(readFileSync(join(dir, "provenance.json"), "utf8"));
    cfg = JSON.parse(readFileSync(join(dir, OUTPUT, worker, "worker.config.json"), "utf8"));
  } catch { return { error: "provenance.json or its worker.config.json cannot be read" }; }
  if (!isObject(prov) || !isObject(cfg)) return { error: "provenance.json or worker.config.json is not an object" };
  const inputs = prov.bundle_inputs, manifest = cfg.manifest;
  if (!isObject(inputs) || !Object.keys(inputs).length) return { error: "provenance.json lists no bundle_inputs" };
  if (typeof cfg.name !== "string" || !cfg.name) return { error: "worker.config.json names no worker" };
  const main = isObject(manifest) ? manifest.mainModule : undefined, modules = isObject(manifest) ? manifest.modules ?? {} : undefined;
  if (typeof main !== "string" || !/^[\w.-]+$/.test(main) || !isObject(modules) || Object.keys(modules).length) return { error: "worker.config.json ships modules beside its main bundle" };
  // What cf uploads is the whole output tree: another Worker, assets or a second module there would ship unread.
  const allowed = new Set([join("v0", "config.json"), join(worker, "worker.config.json"), join(worker, "bundle", main)]);
  let tree: string[];
  try { tree = filesUnder(join(dir, OUTPUT)); } catch { return { error: "the prebuilt output tree cannot be read" }; }
  const extra = tree.filter((f) => !allowed.has(f));
  if (extra.length || !tree.includes(join(worker, "bundle", main))) return { error: `the prebuilt output holds ${extra.length ? extra.slice(0, 3).join(", ") : "no bundle"}, beyond one Worker's config and bundle` };
  if (sha256(join(dir, OUTPUT, worker, "bundle", main)) !== prov.bundle_sha256) return { error: "the bundle does not match provenance.json's bundle_sha256; rebuild", stale: true };
  const out = new Set<string>();
  for (const [p, hash] of Object.entries(inputs)) {
    const abs = resolve(dir, p);
    let isFile = false;
    try { isFile = statSync(abs).isFile(); } catch { /* missing */ }
    if (!isFile) return { error: `provenance input ${p} is gone; rebuild`, stale: true };
    if (typeof hash !== "string" || sha256(abs) !== hash) return { error: `provenance input ${p} changed since the build; rebuild`, stale: true };
    const rel = relative(root, realpathSync(abs));
    // Another repository's file (the workflow definition in the USER repo): no review of this repo reads it, scoped
    // or whole, so skipping it narrows nothing.
    if (outside(rel)) continue;
    if (!tracked.has(rel)) return { error: `provenance input ${rel} is not tracked` };
    out.add(rel);
  }
  if (!out.size) return { error: "no provenance input is in this repo" };
  return { name: cfg.name, inputs: out };
}

/** A fingerprint of everything a prebuilt deploy uploads and the provenance that scoped its review, so Airlock can refuse an upload that changed after the review (ISC-89). */
export function prebuiltFingerprint(dir: string): string {
  const h = createHash("sha256");
  for (const f of [...filesUnder(join(dir, OUTPUT)).map((f) => join(OUTPUT, f)), "provenance.json"].sort()) {
    h.update(f).update("\0");
    try { h.update(readFileSync(join(dir, f))); } catch { h.update("missing"); }
    h.update("\0");
  }
  return h.digest("hex");
}

/** `prebuilt`: Airlock's deploy carries --prebuilt, so cf uploads the Build Output tree and never the config's entrypoint. */
export function deployTarget(deployDir: string, opts: { prebuilt?: boolean } = {}): DeployTarget | { error: string; stale?: true } {
  const top = git(deployDir, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0 || !top.stdout.trim()) return { error: `${deployDir} is not in a git repo` };
  const root = realpathSync(top.stdout.trim());
  const ls = git(root, ["ls-files", "-z"]);
  if (ls.status !== 0) return { error: "git ls-files failed" };
  const tracked = ls.stdout.split("\0").filter(Boolean);
  const trackedSet = new Set(tracked);
  const deployRel = relative(root, realpathSync(deployDir));
  // A prebuilt deploy uploads the output tree whatever config sits beside it, so only its provenance can scope it.
  const cfg = opts.prebuilt ? undefined : readConfig(deployDir);
  let prebuilt: { name: string; inputs: Set<string> } | undefined;
  if (opts.prebuilt) {
    if (!existsSync(join(deployDir, "provenance.json"))) return { error: "the prebuilt output has no provenance.json" };
    const p = readProvenance(deployDir, root, trackedSet);
    if ("error" in p) return p;
    prebuilt = p;
  } else if (typeof cfg === "string") return { error: cfg };
  let name: string, entryRel: string;
  if (prebuilt) {
    name = prebuilt.name;
    entryRel = join(deployRel, "provenance.json");
  } else {
    const c = cfg as { name: string; entrypoint: string };
    const entryPath = resolve(deployDir, c.entrypoint);
    if (!existsSync(entryPath)) return { error: `entrypoint ${c.entrypoint} does not exist` };
    entryRel = relative(root, realpathSync(entryPath));
    if (outside(entryRel)) return { error: `entrypoint ${c.entrypoint} is outside the repo` };
    if (git(root, ["check-ignore", "-q", entryRel]).status === 0) return { error: `entrypoint ${entryRel} is git-ignored` };
    name = c.name;
  }
  const dependencies = new Set<string>();
  for (const f of tracked.filter((t) => t === "package.json" || t.endsWith("/package.json"))) {
    try {
      const pkg = JSON.parse(readFileSync(join(root, f), "utf8"));
      for (const k of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) for (const d of Object.keys(pkg[k] ?? {})) dependencies.add(d);
    } catch { /* an unreadable package.json declares nothing */ }
  }
  const closure = prebuilt ? prebuilt.inputs : importClosure(root, join(root, entryRel), dependencies);
  if (typeof closure === "string") return { error: closure };
  const ships = new Set(closure);
  for (const f of readdirSync(deployDir)) {
    if (!/^(?:cloudflare\.config\.|wrangler\.|vite\.config\.)/.test(f)) continue;
    ships.add(join(deployRel, f).replace(/^\.\//, ""));
    // The build runs its config, so the repo files it imports shape what ships.
    const cfgClosure = importClosure(root, realpathSync(join(deployDir, f)), dependencies);
    if (typeof cfgClosure === "string") return { error: cfgClosure };
    for (const c of cfgClosure) if (!outside(c)) ships.add(c);
  }
  if (!prebuilt) {
    const pub = vitePublicDir(deployDir);
    if ("error" in pub) return pub;
    if (pub.dir !== null) {
      const raw = pub.dir.replace(/\/+$/, "") || ".";
      const pubRel = relative(root, isAbsolute(raw) ? resolve(raw) : resolve(realpathSync(deployDir), raw));
      if (outside(pubRel)) return { error: `the Vite public directory ${pub.dir} is outside the repo` };
      const under = (f: string) => pubRel === "" || f === pubRel || f.startsWith(`${pubRel}/`);
      // A link inside it ships the bytes it points at, which no path in this repo's index names.
      if (git(root, ["ls-files", "-s", "--", pubRel || "."]).stdout.split("\n").some((l) => l.startsWith("120000"))) return { error: `the Vite public directory ${pub.dir} holds a symlink` };
      for (const f of tracked) if (under(f)) ships.add(f);
      // Vite copies from disk, so a file there that git does not track yet still ships, and the uncommitted check blocks it (ISC-62).
      for (const f of git(root, ["ls-files", "--others", "--exclude-standard", "--", pubRel || "."]).stdout.split("\n").filter(Boolean)) ships.add(f);
    }
  }
  for (const start of [dirname(entryRel), deployRel]) {
    for (let d = start; ; d = dirname(d)) {
      for (const f of PACKAGE_FILES) ships.add(d === "." ? f : join(d, f));
      if (d === "." || d === "" || outside(d)) break;
    }
  }
  // What the review reads (predeploy-review ISC-52): what this deploy bundles, the tracked files
  // directly in each folder above the entrypoint and the deploy dir (the Worker's own config and ISA, the root's deploy
  // script and config, the generator beside a build dir), and every test file that imports a bundled file. Code no
  // deploy bundles is reviewed by the run that changes it, never by an unrelated Worker's deploy.
  const reviewed = new Set([...ships].filter((f) => trackedSet.has(f)));
  const above = (start: string) => { const out: string[] = []; for (let d = start; ; d = dirname(d)) { out.push(d === "" ? "." : d); if (d === "." || d === "" || outside(d)) break; } return out; };
  const folders = new Set([...above(dirname(entryRel)), ...above(deployRel)]);
  for (const f of tracked) if (folders.has(dirname(f))) reviewed.add(f);
  // A prebuilt bundle was shaped by the generator that wrote it, the tracked code nearest above the build dir
  // (cloud/build.ts beside cloud/out/<name>): that code is reviewed with what it imports, followed leniently (ISC-87).
  if (prebuilt) {
    const gen = above(deployRel).find((d) => tracked.some((f) => dirname(f) === d && SCANNED[extname(f)]));
    for (const f of tracked.filter((t) => dirname(t) === gen && SCANNED[extname(t)])) {
      const c = importClosure(root, join(root, f), dependencies, true);
      if (typeof c !== "string") for (const x of c) if (!outside(x) && trackedSet.has(x)) reviewed.add(x);
    }
  }
  // Deploy scripts can run repo files that shape what goes live. Review each tracked file a script in these folders
  // names by path, along with its imports.
  for (const s of [...reviewed].filter((f) => /\.(?:sh|bash|zsh)$/.test(f) || (!extname(f) && folders.has(dirname(f))))) {
    let text: string;
    try { text = readFileSync(join(root, s), "utf8"); } catch { continue; }
    for (const f of tracked) {
      if (reviewed.has(f) || !text.includes(f)) continue;
      reviewed.add(f);
      if (SCANNED[extname(f)]) { const c = importClosure(root, join(root, f), dependencies, true); if (typeof c !== "string") for (const x of c) if (!outside(x)) reviewed.add(x); }
    }
  }
  // A test joins the review when it sits in the component that owns this deploy (the nearest folder above the deploy
  // dir with a tracked ISA.md, else the repo root) or imports a bundled file inside it. A test elsewhere that reaches
  // only a shared helper the bundle also carries (Paths.ts) is reviewed by the run that changes it (ISC-594).
  // A generated build dir (cf/build/A) can sit outside the Worker's own folder (Workers/A), so the owner is looked for
  // above the entrypoint as well as above the deploy dir, and a test in either owner joins (2026-11-28 Neon audit).
  const ownerOf = (start: string) => above(start).find((d) => trackedSet.has(d === "." || d === "" ? "ISA.md" : join(d, "ISA.md"))) ?? ".";
  const owners = [...new Set([ownerOf(dirname(entryRel)), ownerOf(deployRel)])];
  const inOwner = (f: string) => owners.some((o) => o === "." || o === "" || f === o || f.startsWith(`${o}/`));
  for (const f of tracked) {
    const loader = SCANNED[extname(f)];
    if (!loader || !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(f)) continue;
    let specs: string[];
    try { specs = new Bun.Transpiler({ loader }).scanImports(readFileSync(join(root, f), "utf8")).map((i) => i.path); } catch { continue; }
    for (const spec of specs) {
      let hit: string;
      try { hit = realpathSync(Bun.resolveSync(spec, dirname(join(root, f)))); } catch { continue; }
      const rel = relative(root, hit);
      if (closure.has(rel) && (inOwner(f) || inOwner(rel))) {
        reviewed.add(f);
        // ISC-596: Include the test's helpers and fixtures so reviewers can read its imports.
        const c = importClosure(root, join(root, f), dependencies, true);
        if (typeof c !== "string") for (const x of c) if (!outside(x) && trackedSet.has(x)) reviewed.add(x);
        break;
      }
    }
  }
  // Review schema migrations with the bundled queries that depend on them (ISC-595).
  // The component that owns the entrypoint, never a generated build dir's: a cf/build/A dir resolves to the repo root.
  const entryOwner = ownerOf(dirname(entryRel));
  const inEntryOwner = (f: string) => entryOwner === "." || entryOwner === "" || f.startsWith(`${entryOwner}/`);
  for (const f of tracked) if (/(?:^|\/)migrations\/.+\.sql$/.test(f) && inEntryOwner(f)) reviewed.add(f);
  return { root, name, entry: entryRel, paths: [...reviewed].sort().map((p) => `:(literal)${p}`), ships: [...ships].sort() };
}

/**
 * Review.ts's arguments for a deploy dir git tracks (predeploy-review ISC-94): what the deploy bundles, as a --target
 * review from the repo root, the same way a generated dir is reviewed (ISC-52), so code the deploy never ships, such as a
 * rebuild beside the live app, stays out of its review. When the shipped code cannot be worked out, the whole repo is
 * reviewed, since an unreadable config can ship files outside the dir.
 */
export function trackedDirReview(cwd: string): { args: string[]; target?: DeployTarget; why?: string } {
  const t = deployTarget(cwd);
  if ("error" in t) {
    const top = git(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim();
    return { args: [top || cwd], why: t.error };
  }
  return { args: [t.root, "--target", t.name, ...t.paths.flatMap((p) => ["--path", p]), ...t.ships.flatMap((p) => ["--ship", p])], target: t };
}

if (import.meta.main) {
  const t = deployTarget(process.argv[2] ?? ".", { prebuilt: process.argv.includes("--prebuilt") });
  console.log(JSON.stringify(t, null, 2));
  process.exit("error" in t ? 1 : 0);
}
