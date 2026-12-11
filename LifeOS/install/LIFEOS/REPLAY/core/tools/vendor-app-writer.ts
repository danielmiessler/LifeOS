#!/usr/bin/env bun
/**
 * Replay core — copy the app writer into a Worker repo that cannot import across repos (ISA ISC-318.1).
 *
 *   bun LIFEOS/REPLAY/core/tools/vendor-app-writer.ts <dest-dir>    write the copy
 *   bun LIFEOS/REPLAY/core/tools/vendor-app-writer.ts <dest-dir> --check   exit 1 when the copy differs
 *
 * The copy keeps the engine's own layout under <dest-dir> (lib/types.ts, core/lib/*.ts), so every relative
 * import resolves as it does here, and every file is byte-identical to its source. A repo that vendors it runs
 * the same check in its own tests, so an engine change that the copy missed fails there.
 *
 * @version 0.0.1.0
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const VENDORED = ["lib/types.ts", "core/lib/canonical.ts", "core/lib/subject.ts", "core/lib/row.ts", "core/lib/app-writer.ts"] as const;
const ROOT = resolve(import.meta.dir, "../..");

/** Files whose copy under dest is missing or differs from the engine's. */
export function drift(dest: string): string[] {
  return VENDORED.filter((f) => { const p = join(dest, f); return !existsSync(p) || readFileSync(p, "utf8") !== readFileSync(join(ROOT, f), "utf8"); });
}

if (import.meta.main) {
  const dest = process.argv[2];
  if (!dest) { console.error("usage: vendor-app-writer.ts <dest-dir> [--check]"); process.exit(2); }
  if (process.argv.includes("--check")) {
    const d = drift(dest);
    console.log(d.length === 0 ? "app writer copy matches" : `app writer copy differs: ${d.join(", ")}`);
    process.exit(d.length === 0 ? 0 : 1);
  }
  for (const f of VENDORED) { const p = join(dest, f); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, readFileSync(join(ROOT, f))); }
  console.log(`copied ${VENDORED.length} files to ${dest}`);
}
