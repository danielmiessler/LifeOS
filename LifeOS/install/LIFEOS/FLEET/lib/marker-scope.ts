import { readFileSync } from "node:fs";
import { posix } from "node:path";

const extensions = ["ts", "tsx", "js", "jsx", "mts", "mjs", "cts", "cjs", "vue", "svelte", "astro"];
const inventory = `*.{${extensions.join(",")}}`;

type Manifest = {
  name?: string;
  workspaces?: string[] | { packages?: string[] };
  exports?: unknown;
  source?: string;
  module?: string;
  main?: string;
};

type Paths = { baseUrl?: string; paths?: Record<string, string[]> };

/** Resolve relative extends only within the checkout inventory. Inherited paths keep their declaring base. */
function pathConfigs(json: Set<string>, read: (file: string) => string) {
  const cache = new Map<string, Paths>();
  function load(file: string): Paths {
    if (cache.has(file)) return cache.get(file)!;
    cache.set(file, {}); // break cycles
    let config: { extends?: string | string[]; compilerOptions?: Paths };
    try { config = Bun.JSONC.parse(read(file)); } catch { return {}; }
    const dir = posix.dirname(file), result: Paths = {};
    for (const ref of [config?.extends ?? []].flat()) {
      if (typeof ref !== "string" || !ref.startsWith(".")) continue;
      const path = posix.join(dir, ref);
      const parent = [path, path + ".json", posix.join(path, "tsconfig.json")].find((p) => json.has(p));
      if (parent) Object.assign(result, load(parent));
    }
    const options = config?.compilerOptions;
    if (typeof options?.baseUrl === "string") result.baseUrl = posix.join(dir, options.baseUrl);
    if (options?.paths) {
      result.paths = options.paths;
      result.baseUrl ??= dir;
    }
    cache.set(file, result);
    return result;
  }
  const configs = new Map<string, Paths>();
  for (const file of json) {
    if (posix.basename(file) !== "tsconfig.json") continue;
    const config = load(file);
    if (config.paths) configs.set(posix.dirname(file), config);
  }
  return configs;
}

function targets(entry: unknown): string[] {
  if (typeof entry === "string") return [entry];
  if (!entry || typeof entry !== "object") return [];
  return Object.entries(entry).flatMap(([key, value]) => key === "types" ? [] : targets(value));
}

/** Both TS paths and package exports support exact names and a single wildcard. */
function mapped(map: object, name: string): string[] {
  if (Object.hasOwn(map, name)) return targets((map as Record<string, unknown>)[name]);
  // The longest prefix wins, as TypeScript resolves them.
  for (const [key, value] of Object.entries(map).sort(([a], [b]) => b.indexOf("*") - a.indexOf("*"))) {
    const [prefix, suffix] = key.split("*");
    if (suffix === undefined || !name.startsWith(prefix!) || !name.endsWith(suffix)) continue;
    const part = name.slice(prefix!.length, name.length - suffix.length);
    return targets(value).map((s) => s.replace("*", () => part));
  }
  return [];
}

/** Resolve only against files in the checkout, including a removed module named by the patch. */
function moduleResolver(files: Set<string>, packages: Map<string, Manifest>, configs: Map<string, Paths>) {
  const named = new Map<string, string>();
  for (const [dir, pkg] of packages) if (pkg.name) named.set(pkg.name, dir);

  function source(path: string): string | undefined {
    if (files.has(path)) return path;
    // TypeScript ESM imports often name the emitted .js file.
    const stem = path.replace(/\.[cm]?jsx?$/, "");
    for (const base of [stem, posix.join(stem, "index")]) {
      for (const ext of extensions) if (files.has(`${base}.${ext}`)) return `${base}.${ext}`;
    }
  }

  return (from: string, spec: string): string | undefined => {
    if (spec.startsWith(".")) return source(posix.join(posix.dirname(from), spec));
    for (let dir = posix.dirname(from); ; dir = posix.dirname(dir)) {
      const config = configs.get(dir);
      if (config?.paths) {
        for (const path of mapped(config.paths, spec)) {
          const file = source(posix.join(config.baseUrl ?? dir, path));
          if (file) return file;
        }
        break;
      }
      if (dir === "." || !configs.size) break;
    }
    const name = spec.split("/", spec.startsWith("@") ? 2 : 1).join("/");
    const dir = named.get(name);
    if (!dir) return;
    const pkg = packages.get(dir)!;
    const subpath = spec.slice(name.length + 1);
    const key = subpath ? `./${subpath}` : ".";
    const exp = pkg.exports;
    const entries = exp && typeof exp === "object" && Object.keys(exp).some((k) => k.startsWith("."))
      ? mapped(exp, key) : subpath ? [] : targets(exp);
    if (!subpath) entries.push(...[pkg.source, pkg.module, pkg.main].filter((s): s is string => typeof s === "string"));
    for (const candidate of [...entries, subpath || "index", posix.join("src", subpath || "index")]) {
      // An exported entry can have a completely different layout from its public subpath.
      const emitted = /^(?:\.\/)?dist\/(.+)$/.exec(candidate);
      const file = (emitted && source(posix.join(dir, "src", emitted[1]!))) ?? source(posix.join(dir, candidate));
      if (file) return file;
    }
  };
}

type Search = (args: string[]) => Promise<string>;

async function checkoutModules(work: string, search: Search) {
  const metadata = ["*.json", "pnpm-workspace.yaml"];
  const listing = await search(["--files", "--null", ...[inventory, ...metadata].flatMap((t) => ["--type-add", `fleet:${t}`]), "-tfleet"]);
  const scripts = new Set<string>(), packages = new Map<string, Manifest>();
  const json = new Set<string>();
  const workspaces: Bun.Glob[] = [];
  const read = (file: string) => readFileSync(posix.join(work, file), "utf8");
  for (const path of listing.split("\0")) {
    if (!path) continue;
    const file = path.replace(/^\.\//, "");
    const dir = posix.dirname(file);
    const name = posix.basename(file);
    if (name !== "package.json" && name !== "pnpm-workspace.yaml") {
      (name.endsWith(".json") ? json : scripts).add(file);
      continue;
    }
    // A malformed fixture still marks a package boundary, even if it supplies no usable package name.
    const text = read(file);
    let patterns: string[] | undefined;
    try {
      if (name === "package.json") {
        const pkg: Manifest = JSON.parse(text);
        packages.set(dir, pkg);
        patterns = Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces?.packages;
      } else {
        patterns = (Bun.YAML.parse(text) as { packages?: string[] } | null)?.packages;
      }
    } catch {
      if (name === "package.json") packages.set(dir, {});
    }
    // A recursive glob also matches every source subdirectory. Use manifests to locate those roots.
    for (const p of patterns ?? []) {
      if (!p.startsWith("!") && !p.endsWith("**")) workspaces.push(new Bun.Glob(posix.join(dir, p)));
    }
  }
  return { scripts, packages, json, workspaces, read };
}

const ts = new Bun.Transpiler({ loader: "ts" }), tsx = new Bun.Transpiler({ loader: "tsx" });
function importsOf(file: string, text: string): string[] {
  if (/\.(vue|svelte)$/.test(file)) text = [...text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join("\n");
  if (file.endsWith(".astro")) text = text.split("---")[1] ?? "";
  try { return (/\.[cm]?ts$/.test(file) ? ts : tsx).scanImports(text).map((i) => i.path); } catch { return []; }
}

/** Each file with everything that imports it, directly or through other modules. */
export async function importersOf(work: string, targets: string[], search: Search): Promise<Map<string, Set<string>>> {
  const { scripts, packages, json, read } = await checkoutModules(work, search);
  const resolve = moduleResolver(scripts, packages, pathConfigs(json, read)), parents = new Map<string, string[]>();
  for (const file of scripts) for (const path of importsOf(file, read(file))) {
    const target = resolve(file, path);
    if (target) parents.set(target, [...parents.get(target) ?? [], file]);
  }
  return new Map(targets.map((target) => {
    const seen = new Set([target]);
    for (const file of seen) for (const parent of parents.get(file) ?? []) seen.add(parent);
    seen.delete(target);
    return [target, seen];
  }));
}

/** Map each changed module to the packages that can see it. Follow imports and re-exports by file,
 * so importing an unrelated entry point in the same library does not admit the whole library. */
export async function markerScope(work: string, origins: string[], candidates: string[], search: Search, moves = new Map<string, string[]>()) {
  const { scripts, packages, json, workspaces, read } = await checkoutModules(work, search);
  const owner = (file: string) => {
    let dir = posix.dirname(file);
    while (dir !== "." && !packages.has(dir) && !workspaces.some((glob) => glob.match(dir))) dir = posix.dirname(dir);
    return dir;
  };
  const dirsInUse = new Set([...origins, ...candidates].map(owner));
  if (dirsInUse.size === 1) return () => true;

  const resolve = moduleResolver(new Set([...scripts, ...origins]), packages, pathConfigs(json, read));
  const parents = new Map<string, Set<string>>();
  const link = (target: string, file: string) => {
    if (!parents.has(target)) parents.set(target, new Set());
    parents.get(target)!.add(file);
  };
  // A --no-renames diff can give us both sides of a move. Follow the destination's
  // actual importers for the old label too, even across a package boundary.
  const sources = new Map<string, number>();
  for (const targets of moves.values()) {
    for (const target of targets) sources.set(target, (sources.get(target) ?? 0) + 1);
  }
  const fallback = new Map<string, string[]>();
  for (const origin of origins) {
    if (scripts.has(origin)) continue;
    const moved = moves.get(origin) ?? [];
    for (const target of moved) link(origin, target);
    const [target] = moved;
    if (target && moved.length === 1 && sources.get(target) === 1 && scripts.has(target)) continue;
    // Ambiguous moves, dynamic locale loaders and unmatched deletions also need
    // importers of the original package.
    const dir = owner(origin);
    if (!fallback.has(dir)) fallback.set(dir, []);
    fallback.get(dir)!.push(origin);
  }
  for (const file of scripts) {
    const dir = owner(file);
    for (const path of importsOf(file, read(file))) {
      const target = resolve(file, path);
      if (!target) continue;
      link(target, file);
      if (fallback.size) {
        const imported = owner(target);
        if (dir !== imported) {
          for (const origin of fallback.get(imported) ?? []) link(origin, file);
        }
      }
    }
  }

  const observers = new Map<string, Set<string>>();
  for (const origin of origins) {
    const seen = new Set([origin]), dirs = new Set<string>();
    for (const file of seen) {
      dirs.add(owner(file));
      for (const parent of parents.get(file) ?? []) seen.add(parent);
    }
    observers.set(origin, dirs);
  }
  // Only the packages the change touches and the packages that import them, never another app's own suite.
  return (origin: string, test: string) => observers.get(origin)!.has(owner(test));
}
