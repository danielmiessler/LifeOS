// "No new dependency since a baseline commit": every dependency package.json carries now was already there, at the same
// version. A dependency that was removed is fine; one added or changed is not. Returns the offending entries.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Deps = Record<string, string>;
const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;

export function newDependenciesSince(base: string, packageDir: string): string[] {
  const shown = spawnSync("git", ["-C", packageDir, "show", `${base}:./package.json`], { encoding: "utf8" });
  if (shown.status !== 0) throw new Error(`cannot read package.json at ${base}: ${shown.stderr}`);
  const before = JSON.parse(shown.stdout) as Partial<Record<(typeof DEP_FIELDS)[number], Deps>>;
  const now = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as typeof before;
  const added: string[] = [];
  for (const field of DEP_FIELDS) {
    for (const [name, version] of Object.entries(now[field] ?? {})) {
      if (before[field]?.[name] !== version) added.push(`${field}: ${name}@${version}`);
    }
  }
  return added;
}
