// The pinned cf, installed once per version into a LifeOS-owned cache and run by its full path.
// Concurrent `bunx <pin>` calls can race while re-linking their shared temporary directory.
// An installed bin is never re-linked by a caller.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { invariant } from "./Invariant";

const DEFAULT_ROOT = join(homedir(), ".cache", "lifeos", "cf");

/** The install directory for one pinned package, named after the pin so moving the pin installs fresh. */
export function cfCacheDir(pkg: string, root = DEFAULT_ROOT): string {
  return join(root, pkg.replace(/[^A-Za-z0-9._-]/g, "_"));
}

/**
 * The argv that runs an installed cf bin. The bin starts with `#!/usr/bin/env node`, so on a host with no
 * Node (a Bun-only Linux install) it is handed to Bun, which runs it unchanged (public issue #3068, @MaswekGit).
 */
export function cfArgv(bin: string, nodeOnPath: boolean): string[] {
  return nodeOnPath ? [bin] : [process.execPath, bin];
}

/**
 * The argv prefix that runs the pinned cf: its installed bin, by full path (launchd has no
 * ~/.bun/bin on PATH). A missing version is installed into a private temp dir and renamed into
 * place in one step, so a concurrent caller never sees a half-installed copy; the loser of an
 * install race keeps the winner's copy.
 */
export function cfCommand(pkg: string, root = DEFAULT_ROOT, nodeOnPath: boolean = Bun.which("node") !== null): string[] {
  const dir = cfCacheDir(pkg, root);
  const bin = join(dir, "node_modules", ".bin", "cf");
  if (existsSync(bin)) return cfArgv(bin, nodeOnPath);
  mkdirSync(dirname(dir), { recursive: true });
  const tmp = mkdtempSync(`${dir}.tmp-`);
  try {
    // Its own package.json makes tmp the project root; without it `bun add` walks up and adds cf
    // to whatever parent project it finds (it wrote LIFEOS/TOOLS/package.json once).
    writeFileSync(join(tmp, "package.json"), `${JSON.stringify({ name: "lifeos-cf-pin", private: true })}\n`);
    const r = spawnSync(process.execPath, ["add", "--exact", pkg], { cwd: tmp, encoding: "utf8" });
    invariant(r.status === 0 && existsSync(join(tmp, "node_modules", ".bin", "cf")), `cf install of ${pkg} failed: ${(r.stderr || r.stdout || "").slice(-400)}`);
    try {
      renameSync(tmp, dir);
    } catch (e) {
      if (!existsSync(bin)) throw e;
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  invariant(existsSync(bin), `cf bin missing after install: ${bin}`);
  return cfArgv(bin, nodeOnPath);
}
