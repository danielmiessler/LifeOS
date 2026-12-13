#!/usr/bin/env bun
/**
 * Worktree.ts — make, release and sweep git worktrees through their one owner (Agents ISA F19; lib/Worktrees.ts).
 *
 *   bun LIFEOS/TOOLS/Worktree.ts make <repo> --run <id> [--ref <ref>] [--branch <name>] [--hours <n>] [--pid <n>] [--allow-config-root]
 *   bun LIFEOS/TOOLS/Worktree.ts lease <path> --run <id> [--hours <n>] [--pid <n>]     a worktree made elsewhere
 *   bun LIFEOS/TOOLS/Worktree.ts done <id|path> [--force]
 *   bun LIFEOS/TOOLS/Worktree.ts list [--json]
 *   bun LIFEOS/TOOLS/Worktree.ts sweep [--dry-run] [--json] [--no-event] [--roots a,b]
 *
 * make refuses this install and its USER tree unless --allow-config-root: a copy of either shares the live USER data.
 * make prints the lease as one JSON line; the worktree is its `path`. A run passes its own pid with --pid so the sweep
 * knows when it ended; without one the lease runs out after --hours (24 by default).
 * done exits 3 when the worktree holds unsaved work (changed or untracked files, or a commit on no branch) and lists it;
 * --force removes it anyway.
 * sweep looks in this install, the USER tree and every repo one level under $LIFEOS_PROJECT_ROOTS (comma or colon
 * separated), else ~/Projects and ~/LocalProjects, and writes one Replay event unless --no-event (a dry run included);
 * a refused event fails the run.
 * Exit codes: 0 ok, 1 failed, 2 usage, 3 held.
 */
import { homedir } from "node:os";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { getClaudeDir, getLifeosDir, lifeosPath } from "./Paths";
import { WorktreeError, done, lease, leases, alive, make, sweep, recordSweep, unsaved } from "./lib/Worktrees";

export function defaultRoots(env = process.env): string[] {
  const home = homedir();
  const named = (env.LIFEOS_PROJECT_ROOTS ?? "").split(/[,:]/).map((s) => s.trim()).filter(Boolean).map((s) => s.replace(/^~(?=$|\/)/, home));
  // The install as launched and the real tree behind it: a session slot is a folder of links with no .git of its own.
  let install = getClaudeDir();
  try { install = dirname(realpathSync(getLifeosDir())); } catch { /* no LIFEOS: the launched path is all there is */ }
  return [getClaudeDir(), install, lifeosPath("USER"), ...(named.length ? named : [join(home, "Projects"), join(home, "LocalProjects")])];
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function num(v: string | undefined, name: string): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new WorktreeError(`${name} needs a positive number, got ${v}`);
  return n;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...args] = argv;
  const json = args.includes("--json");
  switch (cmd) {
    case "make": {
      const repo = args[0];
      if (!repo || repo.startsWith("--")) { console.error("usage: Worktree.ts make <repo> --run <id> [--ref] [--branch] [--hours] [--pid]"); return 2; }
      const l = make({ repo, run: flag(args, "--run") ?? "", ref: flag(args, "--ref"), branch: flag(args, "--branch"), hours: num(flag(args, "--hours"), "--hours"), pid: num(flag(args, "--pid"), "--pid") ?? null, allowConfigRoot: args.includes("--allow-config-root") });
      console.log(JSON.stringify(l));
      return 0;
    }
    case "lease": {
      const path = args[0], run = flag(args, "--run");
      if (!path || !run) { console.error("usage: Worktree.ts lease <path> --run <id> [--hours] [--pid]"); return 2; }
      console.log(JSON.stringify(lease({ path, run, hours: num(flag(args, "--hours"), "--hours"), pid: num(flag(args, "--pid"), "--pid") ?? null })));
      return 0;
    }
    case "done": {
      if (!args[0]) { console.error("usage: Worktree.ts done <id|path> [--force]"); return 2; }
      const r = done(args[0], { force: args.includes("--force") });
      console.log(JSON.stringify(r));
      if (!r.removed) { console.error(`held: ${r.path} has ${r.changes.length} unsaved change(s); commit them, or pass --force to throw them away`); return 3; }
      return 0;
    }
    case "list": {
      const all = leases().map((l) => ({ ...l, live: alive(l), changes: unsaved(l.path).length }));
      if (json) console.log(JSON.stringify(all));
      else if (!all.length) console.log("No leased worktrees.");
      else for (const l of all) console.log(`${l.live ? "Live " : "Ended"}  ${l.run}  ${l.path}${l.changes ? `  (${l.changes} unsaved)` : ""}`);
      return 0;
    }
    case "sweep": {
      const roots = flag(args, "--roots")?.split(",").filter(Boolean) ?? defaultRoots();
      const dryRun = args.includes("--dry-run");
      const rep = sweep({ roots, dryRun });
      let recorded = "skipped";
      if (!args.includes("--no-event")) { // a dry run is recorded too: report-only nights still leave their row
        const { writeEvent } = await import("../REPLAY/index");
        recordSweep(rep, (e) => writeEvent(e) as { ok: boolean; refused?: string }); // throws when refused: the run fails
        recorded = "recorded";
      }
      if (json) console.log(JSON.stringify({ ...rep, event: recorded }));
      else {
        console.log(`Removed ${rep.removed.length} · Kept ${rep.kept.length} live · Held ${rep.held.length} · Released ${rep.forgotten.length} gone · Dead entries ${rep.pruned} · Nobody owns ${rep.unleased.length} · ${rep.repos} repos${dryRun ? " (dry run)" : ""}`);
        for (const h of rep.held) console.log(`  Held  ${h.path}  (${h.changes.length} unsaved)`);
        for (const f of rep.failed) console.log(`  Failed  ${f}`);
        for (const u of rep.unleased) console.log(`  Unowned  ${u.path}  ${u.ageDays}d${u.changes ? `, ${u.changes} unsaved` : ""}`);
      }
      return 0;
    }
    default:
      console.error("usage: Worktree.ts make|lease|done|list|sweep (see the header)");
      return 2;
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => {
    console.error(e instanceof WorktreeError ? e.message : (e as Error).stack ?? String(e));
    process.exit(1);
  });
}

