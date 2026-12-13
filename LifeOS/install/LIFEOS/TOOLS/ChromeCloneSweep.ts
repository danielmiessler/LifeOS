#!/usr/bin/env bun
/**
 * @version 0.0.1.0
 * ChromeCloneSweep — removes the code-sign clones Chrome leaves behind when it is killed.
 *
 * Each Chrome launch copies its app bundle into the per-user folder X/com.google.Chrome.code_sign_clone/ and removes the
 * copy when it quits normally. A Chrome that is killed (a headless capture, an Interceptor restart, a closed session)
 * never removes it. On 2026-12-06 that folder held 112 copies (47 made on 2026-12-05 alone) that du counted as 71 GB.
 * They are APFS clones sharing blocks with the installed app, so removing all 112 freed only 0.8 GB; the real cost is a
 * Chrome update, after which every old clone pins the old app's blocks. They also hid the real leaks from every du of
 * the temp folder. The `disk-growth` workflow runs this hourly: a clone older than STALE_MS that no running
 * process names on its command line is dead and goes; nothing else in the folder is touched.
 *
 * USAGE: bun ChromeCloneSweep.ts [--dry-run]
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";

export const STALE_MS = 3_600_000;
const CLONE = /^code_sign_clone\.[A-Za-z0-9]{6}$/;

/** The clone folder for this user, or null off macOS. */
export function cloneRoot(): string | null {
  const t = spawnSync("getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).stdout?.trim();
  return t ? join(t.replace(/\/T\/?$/, ""), "X", "com.google.Chrome.code_sign_clone") : null;
}

/** Removes dead clones under `root`; `inUse` is every running command line. Returns the folders removed (or that would be). */
export function sweepClones(root: string, inUse: string, now = Date.now(), dryRun = false): string[] {
  let base: string;
  let names: string[];
  try { base = realpathSync(root); names = readdirSync(base); } catch { return []; }
  const removed: string[] = [];
  for (const name of names) {
    if (!CLONE.test(name)) continue;
    const p = join(base, name);
    try {
      const st = lstatSync(p);
      if (!st.isDirectory() || st.isSymbolicLink() || now - st.mtimeMs < STALE_MS) continue;
      if (inUse.includes(name)) continue;
      if (!dryRun) rmSync(p, { recursive: true, force: true });
      removed.push(p);
    } catch { /* gone already, or not ours to read */ }
  }
  return removed;
}

if (import.meta.main) {
  const root = cloneRoot();
  if (!root || !existsSync(root)) { console.log(JSON.stringify({ ok: true, removed: 0 })); process.exit(0); }
  const ps = spawnSync("ps", ["-axww", "-o", "command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (ps.status !== 0) { console.error("chrome-clone-sweep: ps failed; removing nothing"); process.exit(1); }
  const removed = sweepClones(root, ps.stdout, Date.now(), process.argv.includes("--dry-run"));
  console.log(JSON.stringify({ ok: true, removed: removed.length }));
}
