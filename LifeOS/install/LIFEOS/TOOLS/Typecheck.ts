#!/usr/bin/env bun
// ported from public PR #1793, @xmasyx
// wired into `bun run test` where the install's package.json carries the `typecheck` script (the payload's has none) — it had no invoker; public issue #1955, @pybe
// skipped-folder warning names every folder no pass looks at; public issue #2717, @drpaulobernardy
/**
 * @version 1.0.0.6
 * Typecheck.ts — `bun build` does not typecheck. This does.
 *
 * WHY IT EXISTS. Bun bundles without checking types, so a field that is read but
 * never declared bundles cleanly and therefore "compiles". The build was answering
 * a weaker question than the one we thought we were asking, and code stayed broken
 * for days while every signal stayed green.
 *
 * TWO PASSES, NOT ONE:
 *   1. root   — hooks/ + LIFEOS/TOOLS/
 *   2. Pulse  — LIFEOS/PULSE/**
 *
 * They are two passes rather than one wider `include` because Pulse has its own
 * dependencies and its own node_modules; folding it into the root pass makes both
 * resolve against the wrong tree.
 *
 * THE CONFIGS ARE GENERATED AND THROWN AWAY, ON PURPOSE. A file literally named
 * `tsconfig.json` at the install root would be read by BUN AT RUNTIME for module
 * resolution: a single `paths` / `baseUrl` / `jsx` field in it would silently move
 * the behaviour of every live hook and of the running Pulse server. Writing the
 * configs under a non-standard name, and deleting them at the end, makes runtime
 * invariance true BY CONSTRUCTION rather than by discipline — only `tsc -p` ever
 * opens them.
 *
 * THE TOMBSTONE IS LOUD ON PURPOSE. A silent exclusion is a false green with a UI:
 * after a while nobody remembers that some code is not being looked at, and "the
 * typecheck passes" starts to mean less than it appears to. Every run says it out
 * loud. Excluded does not mean healthy — it means NOT LOOKED AT.
 *
 * USAGE  bun LIFEOS/TOOLS/Typecheck.ts
 * EXIT   0 = every pass ran and is clean · 1 = a pass has type errors, a pass was
 *        skipped because its directory is absent, or nothing ran at all. "I could
 *        not look" is never a clean exit.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

/** This file lives at <configRoot>/LIFEOS/TOOLS/, so the root is two levels up.
 *  Derived from the script's own location rather than assumed to be ~/.claude:
 *  the install root is configurable and hardcoding it makes the tool lie on any
 *  install that put it elsewhere. */
const ROOT = resolve(import.meta.dir, "..", "..");
const PULSE = join(ROOT, "LIFEOS", "PULSE");

/**
 * Decide the `types` entry by asking the repo, not by guessing a package name.
 *
 * A hardcoded `types: ["bun"]` is a promise the install may not be able to keep: naming a
 * type package that is not installed under ROOT is a HARD failure (TS2688, "Cannot find type
 * definition file"), and the name that happens to work here resolved out of a node_modules
 * ABOVE ROOT — an accident of this machine, not a property of the install.
 *
 * So: copy whatever ROOT/tsconfig.json already declares, but only when those packages are
 * actually installed under ROOT. Otherwise omit `types` entirely, which degrades to tsc's
 * default @types discovery instead of erroring out, and say so out loud — an unchecked
 * global surface that nobody is told about is the same false green the tombstone exists for.
 */
function typesFromRoot(): { types?: string[]; note?: string } {
  const tsconfigPath = join(ROOT, "tsconfig.json");
  if (!existsSync(tsconfigPath)) return { note: "no tsconfig.json at ROOT" };

  let declared: unknown;
  try {
    declared = JSON.parse(readFileSync(tsconfigPath, "utf-8"))?.compilerOptions?.types;
  } catch (e) {
    return { note: `ROOT/tsconfig.json is not readable JSON (${e instanceof Error ? e.message : e})` };
  }
  if (!Array.isArray(declared) || declared.length === 0) return { note: "ROOT/tsconfig.json declares no `types`" };

  const names = declared.filter((t): t is string => typeof t === "string");
  // Resolution has to land INSIDE ROOT. tsc would happily walk up to an ancestor
  // node_modules, which is exactly the outside-ROOT dependency this avoids.
  const missing = names.filter(
    (n) => !existsSync(join(ROOT, "node_modules", "@types", n)) && !existsSync(join(ROOT, "node_modules", n)),
  );
  if (missing.length > 0) return { note: `not installed under ROOT: ${missing.join(", ")}` };
  return { types: names };
}

const TYPES = typesFromRoot();

const COMPILER_OPTIONS = {
  target: "ESNext",
  module: "ESNext",
  moduleResolution: "bundler",
  // Present only when ROOT can satisfy it; omitted entirely otherwise.
  ...(TYPES.types ? { types: TYPES.types } : {}),
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  esModuleInterop: true,
  allowImportingTsExtensions: true,
  resolveJsonModule: true,
  forceConsistentCasingInFileNames: true,
};

interface Pass {
  label: string;
  /** Directory the generated config is written into; `include` is relative to it. */
  cwd: string;
  include: string[];
  exclude: string[];
  /** Printed when the pass is skipped because `cwd` does not exist. */
  absentNote: string;
  /** A required pass that cannot run makes the whole run incomplete (exit 1). */
  required: boolean;
}

/** The exit decision, kept pure so it can be tested without spawning tsc. */
export function verdict(c: { ran: number; failed: number; skippedRequired: string[] }): { code: 0 | 1; message: string } {
  if (c.skippedRequired.length > 0) return { code: 1, message: `INCOMPLETE: required pass(es) skipped, so nothing can be called clean: ${c.skippedRequired.join(", ")}` };
  if (c.ran === 0) return { code: 1, message: "INCOMPLETE: no typecheck pass ran" };
  if (c.failed > 0) return { code: 1, message: `${c.ran} pass(es) run · ${c.failed} with type errors` };
  return { code: 0, message: `${c.ran} pass(es) run · 0 with type errors` };
}

const PASSES: Pass[] = [
  {
    label: "root (hooks/ + LIFEOS/TOOLS/)",
    cwd: ROOT,
    include: ["hooks/**/*.ts", "LIFEOS/TOOLS/**/*.ts"],
    exclude: ["node_modules", "**/node_modules/**", "LIFEOS/PULSE/**"],
    absentNote: "install root not found",
    required: true,
  },
  {
    label: "Pulse server (LIFEOS/PULSE/**)",
    cwd: PULSE,
    include: ["**/*.ts"],
    // Observability is a self-contained Next.js app with its own package.json,
    // node_modules, next.config.ts and `@/` alias. It deserves its own pass with
    // its own dependencies; folding it in here would only produce noise.
    exclude: ["node_modules", "**/node_modules/**", "Observability/**"],
    absentNote: "LIFEOS/PULSE not present in this install",
    required: true,
  },
];

/** Folders holding .ts that no pass checks: every LIFEOS/* folder except TOOLS and PULSE, PULSE/Observability, and each skills/<name>/Tools. */
export function skippedFolders(root: string = ROOT): string[] {
  const dirs = (p: string): string[] => { try { return readdirSync(p, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules").map((e) => e.name).sort(); } catch { return []; } };
  const out = ["LIFEOS/PULSE/Observability"];
  for (const d of dirs(join(root, "LIFEOS"))) if (d !== "TOOLS" && d !== "PULSE") out.push(`LIFEOS/${d}`);
  for (const d of dirs(join(root, "skills"))) if (existsSync(join(root, "skills", d, "Tools"))) out.push(`skills/${d}/Tools`);
  return out;
}

function main(): void {
console.log("─".repeat(72));
console.log("⚠  TOMBSTONE — not everything is being looked at:");
console.log("   • LIFEOS/PULSE/Observability/**  (standalone Next.js app, own deps)");
{
  const rest = skippedFolders().slice(1);
  if (rest.length) console.log(`   • no pass includes these ${rest.length} folder(s) directly (files they import are still checked): ${rest.join(", ")}`);
}
if (TYPES.types) {
  console.log(`   types: ${JSON.stringify(TYPES.types)} (from ROOT/tsconfig.json, installed under ROOT)`);
} else {
  console.log(`   • bun types unavailable — Bun globals unchecked (${TYPES.note})`);
}
console.log("   Excluded does NOT mean healthy. It means NOT LOOKED AT.");
console.log("─".repeat(72));

let failed = 0;
let ran = 0;
const skippedRequired: string[] = [];

for (const p of PASSES) {
  console.log(`\n▶ ${p.label}`);

  if (!existsSync(p.cwd)) {
    // Loud, and counted as neither pass nor fail: "I could not look" is a
    // different statement from "I looked and it was clean".
    console.log(`⏭  skipped — ${p.absentNote}`);
    if (p.required) skippedRequired.push(p.label);
    continue;
  }

  const configPath = join(p.cwd, ".typecheck.generated.json");
  try {
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          "//": "GENERATED by LIFEOS/TOOLS/Typecheck.ts and deleted at the end of the run. Never named tsconfig.json: Bun reads that name at runtime and a resolution field here would move live behaviour.",
          compilerOptions: COMPILER_OPTIONS,
          include: p.include,
          exclude: p.exclude,
        },
        null,
        2,
      ),
    );

    const r = spawnSync("bunx", ["tsc", "--noEmit", "-p", configPath], {
      stdio: "inherit",
      cwd: p.cwd,
    });
    const status = r.status ?? 1;
    ran++;
    if (status !== 0) failed++;
    console.log(status === 0 ? `✅ ${p.label}: clean` : `❌ ${p.label}: type errors`);
  } finally {
    // Always remove it, including when tsc throws or the run is interrupted, so a
    // stray config can never be left behind where Bun might grow to read it.
    rmSync(configPath, { force: true });
  }
}

// Every pass always runs, even after a failure: stopping at the first one would
// hide the second one's errors, and seeing ALL of them is the entire point.
const v = verdict({ ran, failed, skippedRequired });
console.log(`\n${v.code === 0 ? "✅" : "❌"} ${v.message}`);
process.exit(v.code);
}

if (import.meta.main) main();
